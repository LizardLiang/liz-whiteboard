// e2e/table-definition-fixtures.ts
// Expected 檔案定義表 content for the THOU (機構檔) and SCRole (角色檔) tables,
// transcribed from the two sample workbooks the export mirrors. The seed
// script writes these rows into the database and the spec compares the
// exported workbook with them, so one list drives both sides.
//
// `type` is the lower-case type the whiteboard stores; the export upper-cases
// it (column D) unless it is a generic type with a T-SQL mapping. `length` stays text, as the column field is text.

export interface DefinitionFixtureColumn {
  name: string
  displayName: string
  type: string
  length?: string
  defaultValue?: string
  codeTable?: string
  description?: string
  /** Column D when it is not just `type` upper-cased (a generic type). */
  exportedType?: string
  /** Column H when the export fills it from the type (serial). */
  exportedDefault?: string
}

const sys = (code: string) => `SystemCode. CodeType='${code}'`

export const THOU_DISPLAY_NAME = '機構檔'
export const SCROLE_DISPLAY_NAME = '角色檔'
export const DEFINITION_PROJECT_NAME = 'THIS'

export const THOU_COLUMNS: Array<DefinitionFixtureColumn> = [
  {
    name: 'OUID',
    displayName: '流水號',
    type: 'int',
    defaultValue: 'IDENTITY(1,1)',
  },
  {
    name: 'MemberID',
    displayName: '會員編號',
    type: 'nvarchar',
    length: '10',
    description: '使用者自行輸入',
  },
  {
    name: 'MemberType',
    displayName: '會員類型',
    type: 'char',
    length: '1',
    codeTable: sys('SYS_MemberType'),
    description: 'M=會員、T=學會',
  },
  {
    name: 'OUType',
    displayName: '機構類型',
    type: 'char',
    length: '1',
    codeTable: sys('SYS_OUType'),
    description: '醫院=’H’、長照=’L’',
  },
  {
    name: 'OUCode',
    displayName: '醫事機構代碼',
    type: 'nvarchar',
    length: '50',
  },
  { name: 'OUName', displayName: '機構全銜', type: 'nvarchar', length: '50' },
  {
    name: 'OURate',
    displayName: '評鑑等級',
    type: 'char',
    length: '1',
    codeTable: sys('OURate'),
    description:
      '醫院(醫學中心、區域醫院(含教學)、地區(含教學)、地區(非教學)-100床以上、地區(非教學)-100床以下)\n長照(合格、不合格、優等、甲等、乙等、丙等、丁等)',
  },
  {
    name: 'OUCat',
    displayName: '機構權屬別',
    type: 'char',
    length: '1',
    codeTable: sys('OUCat'),
    description:
      '醫院(私人、財團法人、社團法人、公立)\n長照(一般護理之家、長期照護機構、養護機構、安養機構)',
  },
  {
    name: 'MemberLevel',
    displayName: '會費層級(全民健保給付層級別)',
    type: 'char',
    length: '1',
    defaultValue: 'GETDATE()',
    description:
      '醫學中心、區域醫院(含教學)、地區(含教學)、地區(非教學)-100床以上、地區(非教學)-100床以下、長照',
  },
  {
    name: 'HealthZone',
    displayName: '健保分區業務組',
    type: 'char',
    length: '1',
    defaultValue: "''",
    codeTable: sys('HealthZone'),
    description: '醫院(台北、北區、中區、南區、東區、高屏區)',
  },
  {
    name: 'OUCategory',
    displayName: '機構類別',
    type: 'char',
    length: '1',
    defaultValue: 'GETDATE()',
    codeTable: sys('OUCategory'),
    // The sample holds a vertical-tab control character after 醫院、 ; XML
    // cannot carry it and the export drops it, so it is left out here.
    description: '醫院(醫院、慢性醫院、精神專科醫院)',
  },
  {
    name: 'BedLevel',
    displayName: '床數',
    type: 'char',
    length: '1',
    codeTable: sys('BedLevel'),
    description: '長照(49床以下、50~99床、100床以上)',
  },
  {
    name: 'OUAddr',
    displayName: '機構地址',
    type: 'nvarchar',
    length: '50',
    defaultValue: "''",
  },
  {
    name: 'OUPhone',
    displayName: '機構電話',
    type: 'nvarchar',
    length: '20',
  },
  {
    name: 'OUPIC',
    displayName: '機構負責人姓名',
    type: 'nvarchar',
    length: '20',
  },
  {
    name: 'OUNumber',
    displayName: '機構統一編號',
    type: 'nvarchar',
    length: '8',
  },
  {
    name: 'ReceiptName',
    displayName: '收據抬頭',
    type: 'nvarchar',
    length: '50',
  },
  {
    name: 'ReceiveTYPE',
    displayName: '收發文方式',
    type: 'char',
    length: '1',
    codeTable: sys('SYS_ReceiveTYPE'),
    description: 'P=紙本、E=電子',
  },
  {
    name: 'ReceiveCode',
    displayName: '電子交換機關代碼',
    type: 'varchar',
    length: '17',
  },
  { name: 'JoinYear', displayName: '入會(年)', type: 'varchar', length: '4' },
  { name: 'JoinMonth', displayName: '入會(月)', type: 'varchar', length: '2' },
  {
    name: 'ContractID',
    displayName: '合約起訖對應編號',
    type: 'nvarchar',
    length: '24',
    description: 'YYYYMMDDhhmm+MemberID',
  },
  {
    name: 'ContactUser',
    displayName: '指定聯絡人',
    type: 'varchar',
    length: '10',
  },
  {
    name: 'MemberOn',
    displayName: '會員啟用',
    type: 'char',
    length: '1',
    codeTable: sys('SYS_MemberOn'),
    description: '1=啟用、0=停用',
  },
  {
    name: 'KPIExclude',
    displayName: '指標計算排除',
    type: 'char',
    length: '1',
    description: '1=排除、0=不排除',
  },
  { name: 'Memo', displayName: '備註', type: 'nvarchar', length: '50' },
  {
    name: 'CreatedDate',
    displayName: '建檔時間',
    type: 'datetime',
    defaultValue: 'GETDATE()',
  },
  {
    name: 'CreatedUser',
    displayName: '建檔人員',
    type: 'varchar',
    length: '10',
  },
  {
    name: 'ModifiedDate',
    displayName: '最後修改時間',
    type: 'datetime',
    defaultValue: 'GETDATE()',
  },
  {
    name: 'ModifiedUser',
    displayName: '最後修改人員',
    type: 'varchar',
    length: '10',
  },
  { name: 'TenantID', displayName: 'TenantID', type: 'varchar', length: '20' },
  {
    name: 'OUDean',
    displayName: '院長姓名',
    type: 'nvarchar',
    length: '10',
  },
]

export const SCROLE_COLUMNS: Array<DefinitionFixtureColumn> = [
  { name: 'RoleID', displayName: '角色流水號', type: 'int' },
  {
    name: 'RoleCode',
    displayName: '資料角色代號',
    type: 'nvarchar',
    length: '50',
  },
  {
    name: 'RoleName',
    displayName: '資料角色名稱',
    type: 'nvarchar',
    length: '50',
  },
  {
    name: 'MemberType',
    displayName: '會員類型',
    type: 'char',
    length: '1',
    codeTable: sys('SYS_MemberType'),
    description: 'M=會員、T=學會',
  },
  {
    name: 'OUType',
    displayName: '機構類型',
    type: 'char',
    length: '1',
    codeTable: sys('SYS_OUType'),
    description: '醫院=’H’、長照=’L’',
  },
  {
    name: 'RoleDesc',
    displayName: '資料角色說明',
    type: 'nvarchar',
    length: '255',
  },
  {
    name: 'CreatedDate',
    displayName: '建檔日期',
    type: 'datetime',
    defaultValue: 'GETDATE()',
  },
  {
    name: 'CreatedUser',
    displayName: '建檔人員',
    type: 'nvarchar',
    length: '10',
  },
  {
    name: 'ModifiedDate',
    displayName: '最後修改日期',
    type: 'datetime',
    defaultValue: 'GETDATE()',
  },
  {
    name: 'ModifiedUser',
    displayName: '最後修改人員',
    type: 'nvarchar',
    length: '10',
  },
  { name: 'TenantID', displayName: 'TenantID', type: 'varchar', length: '20' },
]

/** Generic-typed columns appended to SCRole (not in the sample file): the
 * export maps them to T-SQL types. */
export const SCROLE_GENERIC_COLUMNS: Array<DefinitionFixtureColumn> = [
  {
    name: 'Remark',
    displayName: '備註',
    type: 'string',
    length: '50',
    exportedType: 'NVARCHAR',
  },
  {
    name: 'RowSeq',
    displayName: '列序號',
    type: 'serial',
    exportedType: 'INT',
    exportedDefault: 'IDENTITY(1,1)',
  },
]
