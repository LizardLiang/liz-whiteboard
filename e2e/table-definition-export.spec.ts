// e2e/table-definition-export.spec.ts
// End-to-end coverage for the 檔案定義表 export: More tools → Export schema →
// 檔案定義表 (.xlsx / .zip). One selected table downloads a .xlsx; two or more
// download one .zip with a workbook per table; no selection exports every
// table. The workbook cells are compared with the seeded fixture columns, whose
// values are transcribed from the THOU / SCRole sample files
// (e2e/table-definition-fixtures.ts) plus two generic-typed SCRole columns.
//
// Seeded by e2e/seed-table-definition.ts (dedicated project THIS, so no other
// spec can change the board under this one). The export runs fully in the
// browser. The edit step drives the real Column details and table 中文名稱
// popovers, then reloads: persistence is asserted through the database, not
// the Socket.IO broadcast (the dev Vite process has no `io`; see
// playwright.config.ts).
import { execFileSync } from 'node:child_process'
import { expect, test } from '@playwright/test'
import { IDS, clickMoreTool } from './fixtures'
import { settle, tableNode, trackAcks } from './canvas-helpers'
import {
  DEFINITION_PROJECT_NAME,
  SCROLE_COLUMNS,
  SCROLE_DISPLAY_NAME,
  SCROLE_GENERIC_COLUMNS,
  THOU_COLUMNS,
  THOU_DISPLAY_NAME,
} from './table-definition-fixtures'
import type { Download, Page } from '@playwright/test'
import type { DefinitionFixtureColumn } from './table-definition-fixtures'

test.use({ viewport: { width: 1720, height: 1000 } })

const BOARD_URL = `/whiteboard/${IDS.tdefBoard}`
const FORMAT_LABEL = '檔案定義表 (.xlsx / .zip)'

test.beforeEach(() => {
  execFileSync('bun', ['run', 'e2e/seed-table-definition.ts'], {
    stdio: 'inherit',
  })
})

async function downloadBytes(download: Download): Promise<Buffer> {
  const stream = await download.createReadStream()
  const chunks: Array<Buffer> = []
  for await (const chunk of stream) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

/** Read an uncompressed (STORE) zip — the format the export writes. */
function unzipStored(bytes: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  let at = 0
  while (bytes.readUInt32LE(at) === 0x04034b50) {
    expect(bytes.readUInt16LE(at + 8)).toBe(0) // STORE
    const size = bytes.readUInt32LE(at + 18)
    const nameLen = bytes.readUInt16LE(at + 26)
    const extraLen = bytes.readUInt16LE(at + 28)
    const name = bytes.toString('utf8', at + 30, at + 30 + nameLen)
    const start = at + 30 + nameLen + extraLen
    files.set(name, bytes.subarray(start, start + size))
    at = start + size
  }
  return files
}

interface ParsedCell {
  /** Cell value; the cached result for a formula. */
  value: string
  formula?: string
}

function xmlUnescape(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** Read the cells of one worksheet XML the export wrote (inline strings,
 * numbers, formulas with a cached value). */
function parseSheet(xml: string): Map<string, ParsedCell> {
  const cells = new Map<string, ParsedCell>()
  const cellPattern = /<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
  for (const match of xml.matchAll(cellPattern)) {
    const [, ref, , inner = ''] = match
    const formula = /<f>([\s\S]*?)<\/f>/.exec(inner)?.[1]
    const inline = /<t[^>]*>([\s\S]*?)<\/t>/.exec(inner)?.[1]
    const cached = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1]
    const value = inline ?? cached
    if (value === undefined && formula === undefined) continue
    cells.set(ref, {
      value: xmlUnescape(value ?? ''),
      formula: formula === undefined ? undefined : xmlUnescape(formula),
    })
  }
  return cells
}

function readWorkbook(bytes: Buffer) {
  const files = unzipStored(bytes)
  const text = (name: string) => files.get(name)?.toString('utf8') ?? ''
  return {
    files,
    workbook: text('xl/workbook.xml'),
    layout: parseSheet(text('xl/worksheets/sheet1.xml')),
    layoutXml: text('xl/worksheets/sheet1.xml'),
    sqlXml: text('xl/worksheets/sheet2.xml'),
  }
}

async function openBoard(page: Page) {
  trackAcks(page)
  await page.goto(BOARD_URL)
  // The first load of a run compiles the route in the dev server: allow it.
  await expect(
    page.getByRole('heading', { name: 'Table Definition ERD' }),
  ).toBeVisible({ timeout: 45_000 })
  await expect(page.getByRole('status', { name: 'Connected' })).toBeVisible()
  await expect(tableNode(page, 'THOU').first()).toBeVisible()
  await expect(tableNode(page, 'SCRole').first()).toBeVisible()
}

/** Click a table's header strip so the click never lands on a row. */
async function clickTable(page: Page, name: string, ctrl = false) {
  await tableNode(page, name)
    .first()
    .click({
      position: { x: 20, y: 8 },
      modifiers: ctrl ? ['Control'] : undefined,
    })
}

/** Open Export schema, pick 檔案定義表 and return the dialog. */
async function openDefinitionDialog(page: Page) {
  await clickMoreTool(page, /Export schema/)
  const dialog = page.getByRole('dialog', { name: 'Export Schema' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('combobox', { name: 'Format' }).click()
  await page.getByRole('option', { name: FORMAT_LABEL }).click()
  await expect(dialog.getByRole('combobox', { name: 'Format' })).toHaveText(
    FORMAT_LABEL,
  )
  // The header language only applies to the Excel format.
  await expect(
    dialog.getByRole('combobox', { name: 'Header language' }),
  ).toBeHidden()
  return dialog
}

async function exportDefinition(page: Page, countLine: string) {
  const dialog = await openDefinitionDialog(page)
  await expect(dialog.getByTestId('export-definition-count')).toHaveText(
    countLine,
  )
  const downloadPromise = page.waitForEvent('download')
  await dialog.getByRole('button', { name: 'Export' }).click()
  const download = await downloadPromise
  await expect(dialog).toBeHidden()
  return download
}

/** Compare the Layout sheet rows with the fixture columns, cell by cell. */
function expectColumnRows(
  layout: Map<string, ParsedCell>,
  columns: Array<DefinitionFixtureColumn>,
) {
  const cell = (ref: string) => layout.get(ref)?.value ?? ''
  columns.forEach((c, i) => {
    const row = 5 + i
    expect(cell(`B${row}`), `B${row}`).toBe(c.name)
    expect(cell(`C${row}`), `C${row}`).toBe(c.displayName)
    expect(cell(`D${row}`), `D${row}`).toBe(
      c.exportedType ?? c.type.toUpperCase(),
    )
    expect(cell(`E${row}`), `E${row}`).toBe(c.length ?? '')
    expect(cell(`H${row}`), `H${row}`).toBe(
      c.exportedDefault ?? c.defaultValue ?? '',
    )
    expect(cell(`P${row}`), `P${row}`).toBe(c.codeTable ?? '')
    expect(cell(`Q${row}`), `Q${row}`).toBe(c.description ?? '')
  })
}

test.describe('Export 檔案定義表', () => {
  test('two selected tables download one .zip with a workbook per table', async ({
    page,
  }) => {
    await openBoard(page)
    await clickTable(page, 'THOU')
    await clickTable(page, 'SCRole', true)

    const download = await exportDefinition(page, '2 selected tables → 1 .zip')
    expect(download.suggestedFilename()).toBe(
      'Table Definition ERD-檔案定義表.zip',
    )
    const files = unzipStored(await downloadBytes(download))
    expect([...files.keys()].sort()).toEqual(
      [
        `SCRole-${SCROLE_DISPLAY_NAME}.xlsx`,
        `THOU-${THOU_DISPLAY_NAME}.xlsx`,
      ].sort(),
    )
    for (const bytes of files.values()) {
      expect(bytes.subarray(0, 2).toString('latin1')).toBe('PK')
    }
  })

  test('one selected table downloads a single .xlsx', async ({ page }) => {
    await openBoard(page)
    await clickTable(page, 'SCRole')

    const download = await exportDefinition(page, '1 table → .xlsx')
    expect(download.suggestedFilename()).toBe(
      `SCRole-${SCROLE_DISPLAY_NAME}.xlsx`,
    )
    const bytes = await downloadBytes(download)
    expect(bytes.subarray(0, 2).toString('latin1')).toBe('PK')
    const sheet = readWorkbook(bytes)
    expect(sheet.layout.get('E1')?.value).toBe('SCRole')
    expect(sheet.layout.get('E2')?.value).toBe(SCROLE_DISPLAY_NAME)
    // C1 is filled on an export started right after the board loads.
    expect(sheet.layout.get('C1')?.value).toBe(DEFINITION_PROJECT_NAME)
    const columns = [...SCROLE_COLUMNS, ...SCROLE_GENERIC_COLUMNS]
    expectColumnRows(sheet.layout, columns)
    expect(sheet.layout.has(`B${5 + columns.length}`)).toBe(false)

    // Generic types reach column D and the SQL sheet as T-SQL types.
    const sql = [...sheet.sqlXml.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(
      (m) => xmlUnescape(m[1]),
    )
    expect(sql).toContain('    [Remark] [NVARCHAR] (50),')
    expect(sql).toContain('    [RowSeq] [INT] IDENTITY(1,1) NOT NULL,')
  })

  test('no selection exports every table as a .zip', async ({ page }) => {
    await openBoard(page)

    const download = await exportDefinition(
      page,
      'No selection: all 2 tables → .zip',
    )
    expect(download.suggestedFilename()).toBe(
      'Table Definition ERD-檔案定義表.zip',
    )
    const files = unzipStored(await downloadBytes(download))
    expect([...files.keys()].sort()).toEqual(
      [
        `SCRole-${SCROLE_DISPLAY_NAME}.xlsx`,
        `THOU-${THOU_DISPLAY_NAME}.xlsx`,
      ].sort(),
    )
  })

  test('the THOU workbook round-trips the seeded fixture columns', async ({
    page,
  }) => {
    await openBoard(page)
    await clickTable(page, 'THOU')
    const download = await exportDefinition(page, '1 table → .xlsx')
    expect(download.suggestedFilename()).toBe(`THOU-${THOU_DISPLAY_NAME}.xlsx`)
    const { files, workbook, layout, layoutXml, sqlXml } = readWorkbook(
      await downloadBytes(download),
    )

    // Same two sheets as the sample.
    expect(workbook).toContain('<sheet name="匯入Layout"')
    expect(workbook).toContain('<sheet name="SQL"')
    expect(files.has('xl/styles.xml')).toBe(true)

    // Header block (rows 1-2). C1 is the project name read on a direct load.
    const text = (ref: string) => layout.get(ref)?.value
    expect(text('B1')).toBe('系統名稱：')
    expect(text('C1')).toBe(DEFINITION_PROJECT_NAME)
    expect(text('D1')).toBe('英文檔案名稱：')
    expect(text('E1')).toBe('THOU')
    expect(text('F1')).toBe('上傳類別：')
    expect(text('G1')).toBe('檔案定義表')
    expect(text('B2')).toBe('版本號：')
    expect(layout.get('C2')).toBeUndefined()
    expect(text('D2')).toBe('中文檔案名稱：')
    expect(text('E2')).toBe(THOU_DISPLAY_NAME)
    expect(text('F2')).toBe('異動日期：')
    expect(layout.get('G2')?.formula).toBe('NOW()')

    // Two-line column headers (rows 3-4).
    const headers: Array<[string, string, string]> = [
      ['A', '序', '號'],
      ['B', '欄位', '名稱'],
      ['C', '欄位', '中文名稱'],
      ['D', '資料', '型態'],
      ['E', '資料', '長度'],
      ['F', '主鍵', '註記'],
      ['G', 'NULL', '註記'],
      ['H', '初', '始值'],
      ['I', '加密', '註記'],
      ['J', '顯示', '順序'],
      ['K', '資料收載', '起日'],
      ['L', '資料收載', '迄日'],
      ['M', '查詢', '授權註記'],
      ['N', '條件', '設定註記'],
      ['O', '資料', '分類'],
      ['S', '欄位', '邏輯'],
    ]
    for (const [col, top, bottom] of headers) {
      expect(text(`${col}3`), `${col}3`).toBe(top)
      expect(text(`${col}4`), `${col}4`).toBe(bottom)
    }
    expect(text('P4')).toBe('代碼檔')
    expect(text('Q4')).toBe('描述')
    expect(text('R4')).toBe('公式')

    // 32 column rows: B5:E36 and H, P, Q.
    expect(THOU_COLUMNS).toHaveLength(32)
    expectColumnRows(layout, THOU_COLUMNS)
    const lastRow = 5 + THOU_COLUMNS.length - 1
    expect(lastRow).toBe(36)
    expect(layout.has(`B${lastRow + 1}`)).toBe(false)

    // 序 and 顯示順序 count up with formulas, as in the sample.
    expect(layout.get('A5')?.value).toBe('1')
    expect(layout.get('A6')?.formula).toBe('A5+1')
    expect(layout.get('A36')?.value).toBe('32')
    expect(layout.get('J5')?.value).toBe('1')
    expect(layout.get('J36')?.formula).toBe('J35+1')

    // PK mark on OUID only; every other column here is nullable.
    expect(text('F5')).toBe('Y')
    expect(layout.get('F6')).toBeUndefined()
    expect(layout.get('G5')).toBeUndefined()
    expect(text('G6')).toBe('Y')

    // Sample styling: frozen pane D5, yellow fill on J3:S4, 新細明體.
    expect(layoutXml).toContain('<pane xSplit="3" ySplit="4" topLeftCell="D5"')
    const styles = files.get('xl/styles.xml')?.toString('utf8') ?? ''
    expect(styles).toContain('FFFFF2CC')
    expect(styles).toContain('新細明體')

    // SQL sheet: generated T-SQL for the table.
    const sql = [...sqlXml.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) =>
      xmlUnescape(m[1]),
    )
    expect(sql[0]).toBe('CREATE TABLE [dbo].[THOU](')
    expect(sql).toContain('    [OUID] [INT] IDENTITY(1,1) NOT NULL,')
    expect(sql).toContain('    [MemberID] [NVARCHAR] (10),')
    expect(sql).toContain(' CONSTRAINT [PK_THOU] PRIMARY KEY CLUSTERED ')
    expect(sql).toContain('[OUID] ASC')
    expect(sql.slice(-2)).toEqual([') ON [PRIMARY]', 'GO'])
  })

  test('edits made in the Column details and table 中文名稱 popovers reach the export after a reload', async ({
    page,
  }) => {
    await openBoard(page)

    // Double-click the header: the full-DOM edit overlay mounts.
    await tableNode(page, 'THOU')
      .first()
      .dblclick({ position: { x: 40, y: 12 } })
    await expect(page.locator('.table-header')).toHaveCount(1)

    // Column details of MemberID (row 2): type into the real inputs.
    await page
      .getByTestId('column-details-trigger')
      .nth(1)
      .click({ force: true })
    const lengthInput = page.getByTestId('column-details-length')
    await expect(lengthInput).toBeVisible()
    await expect(lengthInput).toHaveValue('10')
    await lengthInput.fill('88')
    await page.getByTestId('column-details-displayName').fill('會員編號改')
    // Escape closes the popover without a blur: the close flush must save.
    await page.keyboard.press('Escape')
    await expect(lengthInput).toBeHidden()
    await settle(page)

    // Code table of MemberType (row 3): leave by clicking the empty canvas.
    await page
      .getByTestId('column-details-trigger')
      .nth(2)
      .click({ force: true })
    const codeTable = page.getByTestId('column-details-codeTable')
    await expect(codeTable).toBeVisible()
    await codeTable.fill("SystemCode. CodeType='CHANGED'")
    await page.mouse.click(300, 600)
    await expect(codeTable).toBeHidden()
    await settle(page)

    // Clicking the empty canvas left edit mode; open the overlay again for
    // the table 中文名稱 (header popover).
    await tableNode(page, 'THOU')
      .first()
      .dblclick({ position: { x: 40, y: 12 } })
    await expect(page.locator('.table-header')).toHaveCount(1)
    await page.getByTestId('table-display-name-trigger').click({ force: true })
    const displayName = page.getByRole('textbox').last()
    await expect(displayName).toBeVisible()
    await displayName.fill('機構檔改')
    await displayName.press('Enter')
    await page.keyboard.press('Escape')
    await settle(page)

    // Reload: the values come back from the database.
    await openBoard(page)
    await clickTable(page, 'THOU')
    const download = await exportDefinition(page, '1 table → .xlsx')
    expect(download.suggestedFilename()).toBe('THOU-機構檔改.xlsx')
    const { layout } = readWorkbook(await downloadBytes(download))
    expect(layout.get('E1')?.value).toBe('THOU')
    expect(layout.get('E2')?.value).toBe('機構檔改')
    expect(layout.get('B6')?.value).toBe('MemberID')
    expect(layout.get('C6')?.value).toBe('會員編號改')
    expect(layout.get('E6')?.value).toBe('88')
    expect(layout.get('P7')?.value).toBe("SystemCode. CodeType='CHANGED'")
    // An untouched column keeps its sample value.
    expect(layout.get('E7')?.value).toBe('1')
  })
})
