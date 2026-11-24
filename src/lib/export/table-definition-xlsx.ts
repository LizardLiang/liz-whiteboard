// src/lib/export/table-definition-xlsx.ts
//
// Export tables as 檔案定義表 workbooks. Each table becomes one .xlsx that
// reproduces the layout of the THOU / SCRole sample files: sheet 匯入Layout
// (header block, two-line column headers, one row per column) and sheet SQL
// (a generated T-SQL CREATE TABLE). One table downloads as a .xlsx; two or
// more download as one .zip that holds one workbook per table.
//
// The workbook is written by hand (no library): the styles, widths and frozen
// pane copy the sample files.

import { columnLetter, escapeXml, safeSheetName, zipStore } from './xlsx-writer'
import { schemaFileStem } from './schema-export'

const XLSX_MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const ZIP_MIME = 'application/zip'

export const DEFINITION_LAYOUT_SHEET = '匯入Layout'
export const DEFINITION_SQL_SHEET = 'SQL'

/** Columns A..S of the layout sheet. */
const LAST_COL = 19
const HEADER_ROWS = 4

// Structural input types: only the fields this module reads.

interface InputColumn {
  name: string
  dataType: string
  isPrimaryKey: boolean
  isNullable?: boolean
  description?: string | null
  displayName?: string | null
  length?: string | null
  defaultValue?: string | null
  codeTable?: string | null
  order?: number
}

interface InputNode {
  id: string
  type?: string
  selected?: boolean
  data: Record<string, unknown>
}

export interface DefinitionTable {
  name: string
  displayName: string | null
  columns: Array<InputColumn>
}

export interface DefinitionExportFile {
  filename: string
  mime: string
  body: Uint8Array
  /** How many tables the file holds. */
  tableCount: number
}

// ── Styles ──────────────────────────────────────────────────────────────────

// cellXfs indexes. Keep in step with STYLES_XML below.
const S = {
  blank: 0,
  head: 1, // rows 1-2: font 12, border, centred
  head2: 2, // rows 3-4: font 12, border, centre / top
  head2Fill: 3, // rows 3-4 columns J..S: same on the yellow fill
  date: 4, // G2: date format
  left: 5, // data cell, left
  center: 6, // data cell, centred
  wrap: 7, // data cell, wrapped (description)
  sql: 8, // SQL sheet text
} as const

const THIN =
  '<left style="thin"/><right style="thin"/><top style="thin"/><bottom style="thin"/><diagonal/>'

const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<numFmts count="1"><numFmt numFmtId="164" formatCode="m/d/yy\\ h:mm"/></numFmts>' +
  '<fonts count="3">' +
  '<font><sz val="12"/><name val="新細明體"/><family val="1"/><charset val="136"/></font>' +
  '<font><sz val="11"/><name val="新細明體"/><family val="1"/><charset val="136"/></font>' +
  '<font><sz val="11"/><name val="微軟正黑體"/><family val="2"/><charset val="136"/></font>' +
  '</fonts>' +
  '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FFFFF2CC"/><bgColor indexed="64"/></patternFill></fill></fills>' +
  `<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border>${THIN}</border></borders>` +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="9">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top"/></xf>' +
  '<xf numFmtId="0" fontId="0" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top"/></xf>' +
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top"/></xf>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top"/></xf>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf>' +
  '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '</cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>'

// ── Sheet cells ─────────────────────────────────────────────────────────────

type Cell =
  | { kind: 'text'; value: string; style: number }
  | { kind: 'number'; value: number; style: number }
  | {
      kind: 'formula'
      formula: string
      /** Cached result, so a viewer that does not recalculate shows a value. */
      cached: string | number
      style: number
    }
  | { kind: 'empty'; style: number }

const text = (value: string, style: number): Cell =>
  value === '' ? { kind: 'empty', style } : { kind: 'text', value, style }

function cellXml(ref: string, cell: Cell): string {
  const s = cell.style ? ` s="${cell.style}"` : ''
  switch (cell.kind) {
    case 'empty':
      return `<c r="${ref}"${s}/>`
    case 'number':
      return `<c r="${ref}"${s}><v>${cell.value}</v></c>`
    case 'text':
      return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${escapeXml(cell.value)}</t></is></c>`
    case 'formula': {
      const isText = typeof cell.cached === 'string'
      const type = isText ? ' t="str"' : ''
      const cached = isText
        ? escapeXml(cell.cached as string)
        : String(cell.cached)
      return `<c r="${ref}"${s}${type}><f>${escapeXml(cell.formula)}</f><v>${cached}</v></c>`
    }
  }
}

function rowXml(rowNumber: number, cells: Map<number, Cell>): string {
  const body = [...cells.entries()]
    .sort(([a], [b]) => a - b)
    .map(([col, cell]) => cellXml(`${columnLetter(col)}${rowNumber}`, cell))
    .join('')
  return `<row r="${rowNumber}">${body}</row>`
}

/** Excel serial date (local clock) of an instant. */
function excelSerial(date: Date): number {
  const localMs = date.getTime() - date.getTimezoneOffset() * 60000
  return localMs / 86400000 + 25569
}

/** A length is a number when it is all digits, else text (e.g. "max"). */
function lengthCell(length: string, style: number): Cell {
  const trimmed = length.trim()
  if (trimmed === '') return { kind: 'empty', style }
  return /^\d+$/.test(trimmed)
    ? { kind: 'number', value: Number(trimmed), style }
    : { kind: 'text', value: trimmed, style }
}

const LAYOUT_WIDTHS = [
  4.1, 17.6, 17, 19.6, 11.6, 13.6, 11.7, 17, 7.4, 9, 11.6, 11.6, 9, 9, 6.7,
  29.9, 26.9, 9.4, 57.4,
]

// Two-line column headers of rows 3 and 4, A..S (blank cells stay blank).
const HEADER_ROW_3 = [
  '序',
  '欄位',
  '欄位',
  '資料',
  '資料',
  '主鍵',
  'NULL',
  '初',
  '加密',
  '顯示',
  '資料收載',
  '資料收載',
  '查詢',
  '條件',
  '資料',
  '',
  '',
  '',
  '欄位',
]
const HEADER_ROW_4 = [
  '號',
  '名稱',
  '中文名稱',
  '型態',
  '長度',
  '註記',
  '註記',
  '始值',
  '註記',
  '順序',
  '起日',
  '迄日',
  '授權註記',
  '設定註記',
  '分類',
  '代碼檔',
  '描述',
  '公式',
  '邏輯',
]

// ── T-SQL types ─────────────────────────────────────────────────────────────

/** Whiteboard generic type to T-SQL base type. A name not listed is written
 * upper-case as typed (int, bigint, date, datetime, money, ...). */
const TSQL_BASE_TYPES: Record<string, string> = {
  string: 'NVARCHAR',
  boolean: 'BIT',
  double: 'FLOAT',
  uuid: 'UNIQUEIDENTIFIER',
  serial: 'INT',
  text: 'NVARCHAR',
  json: 'NVARCHAR',
  array: 'NVARCHAR',
  enum: 'NVARCHAR',
  xml: 'NVARCHAR',
  blob: 'VARBINARY',
  binary: 'VARBINARY',
  timestamp: 'DATETIME2', // T-SQL TIMESTAMP is rowversion, not a date
}

/** Generic types that need an explicit MAX length in T-SQL. */
const TSQL_MAX_TYPES = new Set([
  'text',
  'json',
  'array',
  'enum',
  'xml',
  'blob',
  'binary',
])

const IDENTITY_PATTERN = /^IDENTITY\s*\(\s*(\d+)\s*,\s*(\d+)\s*\)$/i

interface TsqlColumnType {
  /** Upper-case T-SQL type name. */
  type: string
  /** The user's 長度, else MAX for the types that need it, else ''. */
  length: string
  /** Normalised IDENTITY(seed,step), or null when the column has none. */
  identity: string | null
  /** The 初始值 text without the identity part. */
  defaultValue: string
}

/** The T-SQL type of a column, shared by the layout sheet and the SQL sheet. */
function tsqlColumnType(column: InputColumn): TsqlColumnType {
  const generic = column.dataType.trim().toLowerCase()
  const type = TSQL_BASE_TYPES[generic] ?? column.dataType.trim().toUpperCase()
  let length = (column.length ?? '').trim()
  if (length === '' && TSQL_MAX_TYPES.has(generic)) length = 'MAX'
  const stored = (column.defaultValue ?? '').trim()
  const match = IDENTITY_PATTERN.exec(stored)
  let identity: string | null = null
  let defaultValue = stored
  if (match) {
    identity = `IDENTITY(${match[1]},${match[2]})`
    defaultValue = ''
  } else if (generic === 'serial' && stored === '') {
    identity = 'IDENTITY(1,1)'
  }
  return { type, length, identity, defaultValue }
}

function layoutSheetXml(
  table: DefinitionTable,
  projectName: string,
  now: Date,
): string {
  const columns = [...table.columns].sort(
    (a, b) => (a.order ?? 0) - (b.order ?? 0),
  )
  const lastRow = Math.max(HEADER_ROWS + columns.length, HEADER_ROWS)
  const rows = new Map<number, Map<number, Cell>>()
  const setCell = (row: number, col: number, cell: Cell) => {
    let r = rows.get(row)
    if (!r) rows.set(row, (r = new Map()))
    r.set(col, cell)
  }

  // Every cell of A1:S{last} carries a border; start from empty styled cells.
  for (let row = 1; row <= lastRow; row++) {
    for (let col = 0; col < LAST_COL; col++) {
      const style =
        row <= 2
          ? S.head
          : row <= HEADER_ROWS
            ? col >= 9
              ? S.head2Fill
              : S.head2
            : col === 4 || col === 5 || col === 6
              ? S.center
              : col === 16
                ? S.wrap
                : S.left
      setCell(row, col, { kind: 'empty', style })
    }
  }

  const header = (row: number, col: number, value: string) =>
    setCell(row, col, text(value, rows.get(row)!.get(col)!.style))
  header(1, 1, '系統名稱：')
  header(1, 2, projectName)
  header(1, 3, '英文檔案名稱：')
  header(1, 4, table.name)
  header(1, 5, '上傳類別：')
  header(1, 6, '檔案定義表')
  header(2, 1, '版本號：')
  header(2, 3, '中文檔案名稱：')
  header(2, 4, table.displayName ?? '')
  header(2, 5, '異動日期：')
  setCell(2, 6, {
    kind: 'formula',
    formula: 'NOW()',
    cached: excelSerial(now),
    style: S.date,
  })
  HEADER_ROW_3.forEach((v, col) => header(3, col, v))
  HEADER_ROW_4.forEach((v, col) => header(4, col, v))

  columns.forEach((column, i) => {
    const row = HEADER_ROWS + 1 + i
    const style = (col: number) => rows.get(row)!.get(col)!.style
    const sequence = (col: number): Cell =>
      i === 0
        ? { kind: 'number', value: 1, style: style(col) }
        : {
            kind: 'formula',
            formula: `${columnLetter(col)}${row - 1}+1`,
            cached: i + 1,
            style: style(col),
          }
    setCell(row, 0, sequence(0))
    setCell(row, 1, text(column.name, style(1)))
    setCell(row, 2, text(column.displayName ?? '', style(2)))
    const tsql = tsqlColumnType(column)
    setCell(row, 3, text(tsql.type, style(3)))
    setCell(row, 4, lengthCell(tsql.length, style(4)))
    setCell(row, 5, text(column.isPrimaryKey ? 'Y' : '', style(5)))
    setCell(row, 6, text(column.isNullable ? 'Y' : '', style(6)))
    setCell(
      row,
      7,
      text(tsql.identity ?? (column.defaultValue ?? '').trim(), style(7)),
    )
    setCell(row, 9, sequence(9))
    setCell(row, 15, text(column.codeTable ?? '', style(15)))
    setCell(row, 16, text(column.description ?? '', style(16)))
  })

  const cols =
    '<cols>' +
    LAYOUT_WIDTHS.map(
      (w, i) =>
        `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`,
    ).join('') +
    '</cols>'
  const sheetData = [...rows.entries()]
    .sort(([a], [b]) => a - b)
    .map(([row, cells]) => rowXml(row, cells))
    .join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<dimension ref="A1:${columnLetter(LAST_COL - 1)}${lastRow}"/>` +
    '<sheetViews><sheetView tabSelected="1" workbookViewId="0">' +
    '<pane xSplit="3" ySplit="4" topLeftCell="D5" activePane="bottomRight" state="frozen"/>' +
    '<selection pane="topRight"/><selection pane="bottomLeft"/>' +
    '<selection pane="bottomRight" activeCell="D5" sqref="D5"/>' +
    '</sheetView></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="17"/>' +
    cols +
    `<sheetData>${sheetData}</sheetData>` +
    '</worksheet>'
  )
}

// ── SQL sheet ───────────────────────────────────────────────────────────────

/** Escape a name inside [...]. */
const bracket = (name: string): string => `[${name.replace(/]/g, ']]')}]`

/** The T-SQL CREATE TABLE text of a table, one line per sheet row. */
export function tableDefinitionSql(table: DefinitionTable): Array<string> {
  const columns = [...table.columns].sort(
    (a, b) => (a.order ?? 0) - (b.order ?? 0),
  )
  if (columns.length === 0) return [`-- ${table.name}: no columns`]
  const pkColumns = columns.filter((c) => c.isPrimaryKey)
  const lines = [`CREATE TABLE [dbo].${bracket(table.name)}(`]
  columns.forEach((column, i) => {
    const tsql = tsqlColumnType(column)
    let line = `    ${bracket(column.name)} [${tsql.type}]`
    if (tsql.length !== '') line += ` (${tsql.length})`
    if (tsql.identity) line += ` ${tsql.identity}`
    else if (tsql.defaultValue !== '') line += ` DEFAULT ${tsql.defaultValue}`
    // Primary key and identity columns cannot be NULL in SQL Server.
    if (!column.isNullable || column.isPrimaryKey || tsql.identity)
      line += ' NOT NULL'
    // The last column needs no comma when no primary key clause follows.
    if (i < columns.length - 1 || pkColumns.length > 0) line += ','
    lines.push(line)
  })
  if (pkColumns.length > 0) {
    lines.push(
      ` CONSTRAINT ${bracket(`PK_${table.name}`)} PRIMARY KEY CLUSTERED `,
    )
    lines.push('(')
    pkColumns.forEach((column, i) => {
      lines.push(
        `${bracket(column.name)} ASC${i < pkColumns.length - 1 ? ',' : ''}`,
      )
    })
    lines.push(
      ')WITH (PAD_INDEX = OFF, STATISTICS_NORECOMPUTE = OFF, IGNORE_DUP_KEY = OFF, ALLOW_ROW_LOCKS = ON, ALLOW_PAGE_LOCKS = ON) ON [PRIMARY]',
    )
  }
  lines.push(') ON [PRIMARY]')
  lines.push('GO')
  return lines
}

function sqlSheetXml(table: DefinitionTable): string {
  const lines = tableDefinitionSql(table)
  const sheetData = lines
    .map((line, i) => rowXml(i + 1, new Map([[0, text(line, S.sql)]])))
    .join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<dimension ref="A1:A${lines.length}"/>` +
    '<sheetViews><sheetView workbookViewId="0"/></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="17"/>' +
    '<cols><col min="1" max="1" width="61.7" customWidth="1"/></cols>' +
    `<sheetData>${sheetData}</sheetData>` +
    '</worksheet>'
  )
}

// ── Workbook ────────────────────────────────────────────────────────────────

/** Build one 檔案定義表 workbook (.xlsx bytes) for a table. */
export function buildTableDefinitionWorkbook(
  table: DefinitionTable,
  projectName: string,
  now: Date = new Date(),
): Uint8Array {
  const encoder = new TextEncoder()
  const names = [DEFINITION_LAYOUT_SHEET, DEFINITION_SQL_SHEET].map(
    safeSheetName,
  )
  const header = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
  const contentTypes =
    header +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    names
      .map(
        (_, i) =>
          `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join('') +
    '</Types>'
  const rootRels =
    header +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>'
  const workbook =
    header +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<bookViews><workbookView activeTab="0"/></bookViews>' +
    '<sheets>' +
    names
      .map(
        (name, i) =>
          `<sheet name="${escapeXml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
      )
      .join('') +
    '</sheets>' +
    '<calcPr calcId="191029" fullCalcOnLoad="1"/>' +
    '</workbook>'
  const workbookRels =
    header +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    names
      .map(
        (_, i) =>
          `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
      )
      .join('') +
    `<Relationship Id="rId${names.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    '</Relationships>'

  const parts: Array<[string, string]> = [
    ['[Content_Types].xml', contentTypes],
    ['_rels/.rels', rootRels],
    ['xl/workbook.xml', workbook],
    ['xl/_rels/workbook.xml.rels', workbookRels],
    ['xl/styles.xml', STYLES_XML],
    ['xl/worksheets/sheet1.xml', layoutSheetXml(table, projectName, now)],
    ['xl/worksheets/sheet2.xml', sqlSheetXml(table)],
  ]
  return zipStore(parts.map(([name, xml]) => [name, encoder.encode(xml)]))
}

// ── Selection → files ───────────────────────────────────────────────────────

const byName = (a: { name: string }, b: { name: string }) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) ||
  a.name.localeCompare(b.name)

/** The tables an export covers: the selected table nodes, else every table
 * node. Cross-file reference nodes (another type) never export. */
export function selectDefinitionTables(
  nodes: ReadonlyArray<InputNode>,
): Array<DefinitionTable> {
  const tableNodes = nodes.filter(
    (node) => node.type === 'table' && node.data.table,
  )
  const selected = tableNodes.filter((node) => node.selected)
  return (selected.length > 0 ? selected : tableNodes)
    .map((node) => {
      const table = node.data.table as {
        name: string
        displayName?: string | null
        columns?: Array<InputColumn>
      }
      return {
        name: table.name,
        displayName: table.displayName ?? null,
        columns: table.columns ?? [],
      }
    })
    .sort(byName)
}

/** How many tables an export would write, for the dialog's count line. */
export function countDefinitionTables(nodes: ReadonlyArray<InputNode>): {
  count: number
  fromSelection: boolean
} {
  const tableNodes = nodes.filter(
    (node) => node.type === 'table' && node.data.table,
  )
  const selected = tableNodes.filter((node) => node.selected).length
  return selected > 0
    ? { count: selected, fromSelection: true }
    : { count: tableNodes.length, fromSelection: false }
}

/** A file stem from a table name and optional 中文名稱, without the suffix
 * schemaFileStem adds. */
function tableFileStem(table: DefinitionTable): string {
  const name = schemaFileStem(table.name).replace(/-schema$/, '')
  const display = table.displayName?.trim()
  if (!display) return safeStem(name)
  const cleaned = schemaFileStem(display).replace(/-schema$/, '')
  return safeStem(
    display && cleaned !== 'whiteboard' ? `${name}-${cleaned}` : name,
  )
}

/** Windows cannot extract a file named like a device (CON, NUL, COM1, ...). */
function safeStem(stem: string): string {
  return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem) ? `${stem}_` : stem
}

/** Make entry names unique: a repeat gets -2, -3 before the extension. */
function uniqueNames(stems: Array<string>, extension: string): Array<string> {
  const seen = new Map<string, number>()
  const used = new Set<string>()
  return stems.map((stem) => {
    // Compare case-insensitively: Windows and macOS extract Users.xlsx and
    // users.xlsx to the same file.
    const key = stem.toLowerCase()
    let n = seen.get(key) ?? 0
    let name: string
    do {
      n += 1
      name = `${n === 1 ? stem : `${stem}-${n}`}${extension}`
    } while (used.has(name.toLowerCase()))
    seen.set(key, n)
    used.add(name.toLowerCase())
    return name
  })
}

/**
 * Build the file to download for the 檔案定義表 export. One table gives a
 * .xlsx; two or more give a .zip with one workbook each. Returns null when
 * the board has no table to export.
 */
export function buildTableDefinitionExport(
  nodes: ReadonlyArray<InputNode>,
  projectName: string | null | undefined,
  whiteboardName: string | null | undefined,
  now: Date = new Date(),
): DefinitionExportFile | null {
  const tables = selectDefinitionTables(nodes)
  if (tables.length === 0) return null
  const project = projectName ?? ''
  const entries = uniqueNames(tables.map(tableFileStem), '.xlsx')

  if (tables.length === 1) {
    return {
      filename: entries[0],
      mime: XLSX_MIME,
      body: buildTableDefinitionWorkbook(tables[0], project, now),
      tableCount: 1,
    }
  }
  const zip = zipStore(
    tables.map((table, i) => [
      entries[i],
      buildTableDefinitionWorkbook(table, project, now),
    ]),
  )
  const board = schemaFileStem(whiteboardName).replace(/-schema$/, '')
  return {
    filename: `${board}-檔案定義表.zip`,
    mime: ZIP_MIME,
    body: zip,
    tableCount: tables.length,
  }
}

/** Download a built file in the browser. */
export function downloadDefinitionExport(file: DefinitionExportFile): string {
  const blob = new Blob([file.body as BlobPart], { type: file.mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = file.filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
  return file.filename
}

// ── Project name lookup ─────────────────────────────────────────────────────

interface TreeBoardLike {
  id: string
}
interface TreeProjectLike {
  name: string
  whiteboards?: Array<TreeBoardLike>
  folders?: Array<{ whiteboards?: Array<TreeBoardLike> }>
}

/** Name of the project that holds a whiteboard, read from the navigator's
 * cached project tree. Returns undefined when the tree is not loaded. */
export function findProjectNameOfWhiteboard(
  tree: unknown,
  whiteboardId: string,
): string | undefined {
  if (!Array.isArray(tree)) return undefined
  for (const project of tree as Array<TreeProjectLike>) {
    const inRoot = project.whiteboards?.some((b) => b.id === whiteboardId)
    const inFolder = project.folders?.some((f) =>
      f.whiteboards?.some((b) => b.id === whiteboardId),
    )
    if (inRoot || inFolder) return project.name
  }
  return undefined
}
