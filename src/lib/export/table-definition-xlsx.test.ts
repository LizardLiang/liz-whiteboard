import { describe, expect, it } from 'vitest'
import {
  buildTableDefinitionExport,
  buildTableDefinitionWorkbook,
  countDefinitionTables,
  findProjectNameOfWhiteboard,
  tableDefinitionSql,
} from './table-definition-xlsx'
import { crc32 } from './xlsx-writer'

const NOW = new Date('2026-11-24T08:30:00Z')
const decoder = new TextDecoder()

function unzipBytes(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const files = new Map<string, Uint8Array>()
  let at = 0
  while (view.getUint32(at, true) === 0x04034b50) {
    const crc = view.getUint32(at + 14, true)
    const size = view.getUint32(at + 18, true)
    const nameLen = view.getUint16(at + 26, true)
    const extraLen = view.getUint16(at + 28, true)
    const name = decoder.decode(bytes.subarray(at + 30, at + 30 + nameLen))
    const start = at + 30 + nameLen + extraLen
    const data = bytes.subarray(start, start + size)
    expect(crc32(data)).toBe(crc)
    files.set(name, data)
    at = start + size
  }
  return files
}

function unzipText(bytes: Uint8Array): Map<string, string> {
  return new Map(
    [...unzipBytes(bytes)].map(([name, data]) => [name, decoder.decode(data)]),
  )
}

const col = (
  name: string,
  dataType: string,
  order: number,
  extra: Record<string, unknown> = {},
) => ({
  name,
  dataType,
  order,
  isPrimaryKey: false,
  isNullable: false,
  ...extra,
})

const thou = {
  name: 'THOU',
  displayName: '機構檔',
  columns: [
    col('MemberID', 'nvarchar', 1, {
      displayName: '會員編號',
      length: '10',
      description: '使用者自行輸入',
    }),
    col('OUID', 'int', 0, {
      isPrimaryKey: true,
      displayName: '流水號',
      defaultValue: 'IDENTITY(1,1)',
    }),
    col('CreatedDate', 'datetime', 2, {
      isNullable: true,
      displayName: '建檔時間',
      defaultValue: 'GETDATE()',
    }),
    col('MemberType', 'char', 3, {
      length: '1',
      codeTable: "SystemCode. CodeType='SYS_MemberType'",
    }),
  ],
}

const tableNode = (
  id: string,
  table: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({ id, type: 'table', data: { table }, ...extra })

const scrole = {
  name: 'SCRole',
  displayName: '角色檔',
  columns: [col('RoleID', 'int', 0, { isPrimaryKey: true })],
}

describe('buildTableDefinitionWorkbook', () => {
  const files = unzipText(buildTableDefinitionWorkbook(thou, 'THIS', NOW))
  const layout = files.get('xl/worksheets/sheet1.xml')!
  const sql = files.get('xl/worksheets/sheet2.xml')!

  it('writes the two sheets in the sample order', () => {
    const workbook = files.get('xl/workbook.xml')!
    expect(workbook).toContain('name="匯入Layout"')
    expect(workbook.indexOf('匯入Layout')).toBeLessThan(
      workbook.indexOf('name="SQL"'),
    )
    expect([...files.keys()]).toContain('xl/styles.xml')
  })

  it('writes the header block and both header rows as in the sample', () => {
    for (const text of [
      '系統名稱：',
      'THIS',
      '英文檔案名稱：',
      'THOU',
      '上傳類別：',
      '檔案定義表',
      '版本號：',
      '中文檔案名稱：',
      '機構檔',
      '異動日期：',
      '序',
      '號',
      '資料收載',
      '授權註記',
      '代碼檔',
      '描述',
      '邏輯',
    ]) {
      expect(layout).toContain(`>${text}</t>`)
    }
    // G2 is NOW() with a cached serial and the date format style.
    expect(layout).toMatch(/<c r="G2" s="4"><f>NOW\(\)<\/f><v>[\d.]+<\/v><\/c>/)
  })

  it('writes one row per column in order, with formulas and cached values', () => {
    // Order: OUID (0), MemberID (1), CreatedDate (2), MemberType (3).
    expect(layout).toContain('<c r="A5" s="5"><v>1</v></c>')
    expect(layout).toMatch(/<c r="A6"[^>]*><f>A5\+1<\/f><v>2<\/v><\/c>/)
    expect(layout).toMatch(/<c r="J8"[^>]*><f>J7\+1<\/f><v>4<\/v><\/c>/)
    expect(layout).toContain('>OUID</t>')
    expect(layout).toContain('>INT</t>')
    expect(layout).toContain('>NVARCHAR</t>')
    expect(layout).toContain('<c r="E6" s="6"><v>10</v></c>')
    expect(layout).toMatch(/<c r="F5"[^>]*t="inlineStr"><is><t[^>]*>Y</)
    expect(layout).toMatch(/<c r="G7"[^>]*t="inlineStr"><is><t[^>]*>Y</)
    expect(layout).not.toMatch(/<c r="F6"[^>]*t="inlineStr"/)
    expect(layout).toContain('>IDENTITY(1,1)</t>')
    expect(layout).toContain('>GETDATE()</t>')
    expect(layout).toContain(
      "SystemCode. CodeType='SYS_MemberType'".replace(/'/g, '&apos;'),
    )
    expect(layout).toContain('>使用者自行輸入</t>')
  })

  it('freezes at D5 and sets the sample column widths', () => {
    expect(layout).toContain('topLeftCell="D5"')
    expect(layout).toContain('xSplit="3" ySplit="4"')
    expect(layout).toContain('<col min="2" max="2" width="17.6"')
    expect(layout).toContain('<col min="19" max="19" width="57.4"')
    expect(sql).toContain('<col min="1" max="1" width="61.7"')
  })

  it('styles fonts, borders and the yellow fill like the sample', () => {
    const styles = files.get('xl/styles.xml')!
    expect(styles).toContain('<name val="新細明體"/>')
    expect(styles).toContain('<sz val="12"/>')
    expect(styles).toContain('rgb="FFFFF2CC"')
    expect(styles).toContain('formatCode="m/d/yy\\ h:mm"')
    expect(styles).toContain('<cellXfs count="9">')
    expect(styles.match(/<xf [^>]*xfId="0"/g)).toHaveLength(9)
    // Every cell of A1:S8 has a style; J3 and S4 sit on the fill (style 3).
    expect(layout).toContain('<dimension ref="A1:S8"/>')
    expect(layout).toMatch(/<c r="J3" s="3"/)
    expect(layout).toMatch(/<c r="S4" s="3"/)
    expect(layout).toMatch(/<c r="A1" s="1"\/>/)
    expect(layout).toMatch(/<c r="S8" s="5"\/>/)
    // Description column wraps.
    expect(layout).toMatch(/<c r="Q5" s="7"/)
  })

  it('writes a header-only sheet for a table without columns', () => {
    const empty = unzipText(
      buildTableDefinitionWorkbook(
        { name: 'E', displayName: null, columns: [] },
        '',
        NOW,
      ),
    )
    const sheet = empty.get('xl/worksheets/sheet1.xml')!
    expect(sheet).toContain('<dimension ref="A1:S4"/>')
    expect(sheet).not.toContain('<f>A')
    const sql = empty.get('xl/worksheets/sheet2.xml')!
    expect(sql).toContain('-- E: no columns')
    expect(sql).not.toContain('CREATE TABLE')
  })
})

describe('tableDefinitionSql', () => {
  it('generates T-SQL with identity, default, NOT NULL and the PK clause', () => {
    const lines = tableDefinitionSql(thou)
    expect(lines[0]).toBe('CREATE TABLE [dbo].[THOU](')
    expect(lines[1]).toBe('    [OUID] [INT] IDENTITY(1,1) NOT NULL,')
    expect(lines[2]).toBe('    [MemberID] [NVARCHAR] (10) NOT NULL,')
    expect(lines[3]).toBe('    [CreatedDate] [DATETIME] DEFAULT GETDATE(),')
    expect(lines.slice(-7)).toEqual([
      '    [MemberType] [CHAR] (1) NOT NULL,',
      ' CONSTRAINT [PK_THOU] PRIMARY KEY CLUSTERED ',
      '(',
      '[OUID] ASC',
      ')WITH (PAD_INDEX = OFF, STATISTICS_NORECOMPUTE = OFF, IGNORE_DUP_KEY = OFF, ALLOW_ROW_LOCKS = ON, ALLOW_PAGE_LOCKS = ON) ON [PRIMARY]',
      ') ON [PRIMARY]',
      'GO',
    ])
  })

  it('omits the constraint when no column is a primary key, and comma-separates several', () => {
    const none = tableDefinitionSql({
      name: 'N',
      displayName: null,
      columns: [col('a', 'int', 0), col('b', 'int', 1, { isNullable: true })],
    })
    expect(none).toEqual([
      'CREATE TABLE [dbo].[N](',
      '    [a] [INT] NOT NULL,',
      '    [b] [INT]',
      ') ON [PRIMARY]',
      'GO',
    ])
    const two = tableDefinitionSql({
      name: 'K',
      displayName: null,
      columns: [
        col('a', 'int', 0, { isPrimaryKey: true }),
        col('b', 'int', 1, { isPrimaryKey: true }),
      ],
    })
    expect(two).toContain('[a] ASC,')
    expect(two).toContain('[b] ASC')
  })
})

describe('T-SQL types', () => {
  const sqlOf = (columns: Array<ReturnType<typeof col>>) =>
    tableDefinitionSql({ name: 'T', displayName: null, columns })
  const layoutOf = (columns: Array<ReturnType<typeof col>>) =>
    unzipText(
      buildTableDefinitionWorkbook(
        { name: 'T', displayName: null, columns },
        '',
        NOW,
      ),
    ).get('xl/worksheets/sheet1.xml')!

  it('maps generic types to T-SQL in column D and the SQL sheet', () => {
    const columns = [
      col('s', 'string', 0, { length: '50', isNullable: true }),
      col('b', 'boolean', 1, { isNullable: true }),
      col('d', 'double', 2, { isNullable: true }),
      col('u', 'uuid', 3, { isNullable: true }),
      col('ts', 'timestamp', 4, { isNullable: true }),
      col('v', 'varchar', 5, { length: '8', isNullable: true }),
      col('nv', 'nvarchar', 6, { length: '9', isNullable: true }),
      col('nc', 'nchar', 7, { length: '2', isNullable: true }),
    ]
    const sql = sqlOf(columns)
    expect(sql).toContain('    [s] [NVARCHAR] (50),')
    expect(sql).toContain('    [b] [BIT],')
    expect(sql).toContain('    [d] [FLOAT],')
    expect(sql).toContain('    [u] [UNIQUEIDENTIFIER],')
    expect(sql).toContain('    [ts] [DATETIME2],')
    expect(sql).toContain('    [v] [VARCHAR] (8),')
    expect(sql).toContain('    [nv] [NVARCHAR] (9),')
    expect(sql).toContain('    [nc] [NCHAR] (2)')
    const layout = layoutOf(columns)
    for (const type of [
      'NVARCHAR',
      'BIT',
      'FLOAT',
      'UNIQUEIDENTIFIER',
      'DATETIME2',
    ]) {
      expect(layout).toContain(`>${type}</t>`)
    }
    expect(layout).not.toContain('>STRING</t>')
    expect(layout).not.toContain('>BOOLEAN</t>')
  })

  it('writes MAX for text-like and binary types without a length; a user length wins', () => {
    const columns = [
      col('t', 'text', 0, { isNullable: true }),
      col('j', 'json', 1, { isNullable: true }),
      col('bl', 'blob', 2, { isNullable: true }),
      col('t2', 'text', 3, { length: '300', isNullable: true }),
    ]
    const sql = sqlOf(columns)
    expect(sql).toContain('    [t] [NVARCHAR] (MAX),')
    expect(sql).toContain('    [j] [NVARCHAR] (MAX),')
    expect(sql).toContain('    [bl] [VARBINARY] (MAX),')
    expect(sql).toContain('    [t2] [NVARCHAR] (300)')
    const layout = layoutOf(columns)
    expect(layout).toContain('>MAX</t>')
    expect(layout).toContain('<v>300</v>')
  })

  it('serial is INT IDENTITY(1,1) when 初始值 is empty', () => {
    const columns = [col('id', 'serial', 0, { isPrimaryKey: true })]
    expect(sqlOf(columns)[1]).toBe('    [id] [INT] IDENTITY(1,1) NOT NULL,')
    const layout = layoutOf(columns)
    expect(layout).toContain('>INT</t>')
    expect(layout).toContain('>IDENTITY(1,1)</t>')
  })
})

describe('tableDefinitionSql edge cases', () => {
  it('writes a comment for a table without columns', () => {
    expect(
      tableDefinitionSql({ name: 'E', displayName: null, columns: [] }),
    ).toEqual(['-- E: no columns'])
  })

  it('a primary key column is NOT NULL even when marked nullable', () => {
    const lines = tableDefinitionSql({
      name: 'P',
      displayName: null,
      columns: [col('a', 'int', 0, { isPrimaryKey: true, isNullable: true })],
    })
    expect(lines[1]).toBe('    [a] [INT] NOT NULL,')
  })

  it('normalises IDENTITY spacing and case', () => {
    const lines = tableDefinitionSql({
      name: 'I',
      displayName: null,
      columns: [col('a', 'int', 0, { defaultValue: 'identity ( 10 , 5 )' })],
    })
    expect(lines[1]).toBe('    [a] [INT] IDENTITY(10,5) NOT NULL')
  })

  it("escapes ']' in table and column names", () => {
    const lines = tableDefinitionSql({
      name: 'a]b',
      displayName: null,
      columns: [col('c]d', 'int', 0, { isPrimaryKey: true })],
    })
    expect(lines[0]).toBe('CREATE TABLE [dbo].[a]]b](')
    expect(lines[1]).toBe('    [c]]d] [INT] NOT NULL,')
    expect(lines).toContain(' CONSTRAINT [PK_a]]b] PRIMARY KEY CLUSTERED ')
    expect(lines).toContain('[c]]d] ASC')
  })
})

describe('reserved file names', () => {
  it('appends _ to a stem Windows reserves', () => {
    const file = buildTableDefinitionExport(
      [
        tableNode('1', { name: 'CON', displayName: null, columns: [] }),
        tableNode('2', { name: 'nul', displayName: null, columns: [] }),
        tableNode('3', { name: 'COM1', displayName: null, columns: [] }),
        tableNode('4', { name: 'CONSOLE', displayName: null, columns: [] }),
      ],
      '',
      'B',
      NOW,
    )!
    expect([...unzipBytes(file.body).keys()].sort()).toEqual(
      ['CON_.xlsx', 'nul_.xlsx', 'COM1_.xlsx', 'CONSOLE.xlsx'].sort(),
    )
  })
})

describe('buildTableDefinitionExport', () => {
  const nodes = [
    tableNode('1', thou),
    tableNode('2', scrole),
    { id: '3', type: 'externalTable', data: { table: { name: 'EXT' } } },
  ]

  it('one selected table gives <NAME>-<displayName>.xlsx', () => {
    const file = buildTableDefinitionExport(
      [tableNode('1', thou, { selected: true }), tableNode('2', scrole)],
      'THIS',
      'Board',
      NOW,
    )!
    expect(file.filename).toBe('THOU-機構檔.xlsx')
    expect(file.mime).toContain('spreadsheetml.sheet')
    expect(file.tableCount).toBe(1)
    expect(unzipBytes(file.body).has('xl/workbook.xml')).toBe(true)
  })

  it('a table without displayName gives <NAME>.xlsx', () => {
    const file = buildTableDefinitionExport(
      [tableNode('1', { ...scrole, displayName: null })],
      '',
      'Board',
      NOW,
    )!
    expect(file.filename).toBe('SCRole.xlsx')
  })

  it('two selected tables give a zip with one workbook each', () => {
    const file = buildTableDefinitionExport(
      [
        tableNode('1', thou, { selected: true }),
        tableNode('2', scrole, { selected: true }),
        {
          id: '3',
          type: 'externalTable',
          selected: true,
          data: { table: { name: 'EXT' } },
        },
      ],
      'THIS',
      'My Board',
      NOW,
    )!
    expect(file.filename).toBe('My Board-檔案定義表.zip')
    expect(file.mime).toBe('application/zip')
    expect(file.tableCount).toBe(2)
    const entries = unzipBytes(file.body)
    expect([...entries.keys()]).toEqual([
      'SCRole-角色檔.xlsx',
      'THOU-機構檔.xlsx',
    ])
    const inner = unzipText(entries.get('THOU-機構檔.xlsx')!)
    expect(inner.get('xl/worksheets/sheet1.xml')).toContain('>THIS</t>')
  })

  it('no selection exports every table node, never a reference node', () => {
    const file = buildTableDefinitionExport(nodes, 'THIS', 'Board', NOW)!
    expect(file.tableCount).toBe(2)
    expect([...unzipBytes(file.body).keys()]).toEqual([
      'SCRole-角色檔.xlsx',
      'THOU-機構檔.xlsx',
    ])
  })

  it('returns null when the board has no table', () => {
    expect(buildTableDefinitionExport([], 'p', 'b', NOW)).toBeNull()
  })

  it('numbers duplicate entry names and cleans file names', () => {
    const file = buildTableDefinitionExport(
      [
        tableNode('1', { name: 'a/b', displayName: null, columns: [] }),
        tableNode('2', { name: 'a/b', displayName: null, columns: [] }),
      ],
      'p',
      'b',
      NOW,
    )!
    expect([...unzipBytes(file.body).keys()]).toEqual([
      'a_b.xlsx',
      'a_b-2.xlsx',
    ])
  })

  it('treats entry names that differ only by case as duplicates', () => {
    const file = buildTableDefinitionExport(
      [
        tableNode('1', { name: 'Users', displayName: null, columns: [] }),
        tableNode('2', { name: 'users', displayName: null, columns: [] }),
      ],
      'p',
      'b',
      NOW,
    )!
    expect([...unzipBytes(file.body).keys()]).toEqual([
      'users.xlsx',
      'Users-2.xlsx',
    ])
  })

  it('counts the tables an export would write', () => {
    expect(countDefinitionTables(nodes)).toEqual({
      count: 2,
      fromSelection: false,
    })
    expect(
      countDefinitionTables([
        tableNode('1', thou, { selected: true }),
        tableNode('2', scrole),
      ]),
    ).toEqual({ count: 1, fromSelection: true })
  })
})

describe('findProjectNameOfWhiteboard', () => {
  const tree = [
    { name: 'P1', whiteboards: [{ id: 'w1' }], folders: [] },
    {
      name: 'THIS',
      whiteboards: [],
      folders: [{ whiteboards: [{ id: 'w2' }] }],
    },
  ]
  it('finds the project of a root or folder board', () => {
    expect(findProjectNameOfWhiteboard(tree, 'w1')).toBe('P1')
    expect(findProjectNameOfWhiteboard(tree, 'w2')).toBe('THIS')
  })
  it('returns undefined when absent or the tree is not loaded', () => {
    expect(findProjectNameOfWhiteboard(tree, 'zz')).toBeUndefined()
    expect(findProjectNameOfWhiteboard(undefined, 'w1')).toBeUndefined()
  })
})
