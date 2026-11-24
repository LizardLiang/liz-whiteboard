// src/data/definition-fields.test.ts
// Table-definition fields: Column.displayName / length / defaultValue /
// codeTable and DiagramTable.displayName travel through create, update,
// duplicate, snapshot capture + restore, and the schema diff.

import { beforeEach, describe, expect, it } from 'vitest'

import {
  createColumn,
  duplicateColumn,
  findColumnsByTableId,
  updateColumn,
} from './column'
import {
  createDiagramTable,
  findDiagramTablesByWhiteboardId,
  updateDiagramTable,
} from './diagram-table'
import {
  captureWhiteboardState,
  createWhiteboardSnapshot,
  restoreWhiteboardFromSnapshot,
} from './whiteboard-snapshot'
import {
  createColumnSchema,
  dataTypeSchema,
  updateColumnSchema,
  updateTableSchema,
} from './schema'
import { diffBoards } from '@/lib/schema-diff'
import { makeProject, makeUser, makeWhiteboard, resetDb } from '@/test/db-helpers'
import { SYSTEM } from '@/lib/schema-changelog'

beforeEach(() => resetDb())

async function setup() {
  const p = makeProject()
  const wb = makeWhiteboard({ projectId: p.id })
  const table = await createDiagramTable(
    { whiteboardId: wb.id, name: 'THOU', displayName: '機構檔' },
    SYSTEM,
  )
  return { wb, table }
}

describe('definition fields', () => {
  it('accepts nvarchar and nchar types', () => {
    expect(dataTypeSchema.safeParse('nvarchar').success).toBe(true)
    expect(dataTypeSchema.safeParse('nchar').success).toBe(true)
  })

  it('bounds the new field lengths', () => {
    expect(
      updateColumnSchema.safeParse({ displayName: 'x'.repeat(101) }).success,
    ).toBe(false)
    expect(updateColumnSchema.safeParse({ length: 'x'.repeat(21) }).success).toBe(
      false,
    )
    expect(
      updateColumnSchema.safeParse({ defaultValue: 'x'.repeat(201) }).success,
    ).toBe(false)
    expect(
      updateColumnSchema.safeParse({ codeTable: 'x'.repeat(201) }).success,
    ).toBe(false)
    expect(
      updateTableSchema.safeParse({ displayName: 'x'.repeat(101) }).success,
    ).toBe(false)
    expect(
      createColumnSchema.safeParse({
        tableId: '7a1f6d1e-2b0c-4c53-9a43-0a8d1d9f0a11',
        name: 'c',
        dataType: 'nvarchar',
        length: '50',
      }).success,
    ).toBe(true)
  })

  it('stores a table displayName and clears it with an empty string', async () => {
    const { wb, table } = await setup()
    expect(table.displayName).toBe('機構檔')
    const cleared = await updateDiagramTable(table.id, { displayName: '' }, SYSTEM)
    expect(cleared.displayName).toBeNull()
    expect(await findDiagramTablesByWhiteboardId(wb.id)).toHaveLength(1)
  })

  it('creates, updates and duplicates a column with the four fields', async () => {
    const { table } = await setup()
    const col = await createColumn(
      {
        tableId: table.id,
        name: 'OUID',
        dataType: 'nvarchar',
        displayName: '機構代碼',
        length: '50',
        defaultValue: 'x',
        codeTable: 'ORG',
        isPrimaryKey: false,
        isForeignKey: false,
        isUnique: false,
        isNullable: false,
        order: 0,
      },
      SYSTEM,
    )
    expect(col).toMatchObject({
      displayName: '機構代碼',
      length: '50',
      defaultValue: 'x',
      codeTable: 'ORG',
    })

    const updated = await updateColumn(
      col.id,
      { length: '100', codeTable: '' },
      SYSTEM,
    )
    expect(updated.length).toBe('100')
    expect(updated.codeTable).toBeNull()
    expect(updated.displayName).toBe('機構代碼')

    const dup = await duplicateColumn(col.id, SYSTEM)
    expect(dup).toMatchObject({
      displayName: '機構代碼',
      length: '100',
      defaultValue: 'x',
      codeTable: null,
    })
    expect((await findColumnsByTableId(table.id)).length).toBe(2)
  })

  it('captures and restores the fields through a snapshot', async () => {
    const { wb, table } = await setup()
    const user = makeUser()
    await createColumn(
      {
        tableId: table.id,
        name: 'OUID',
        dataType: 'nvarchar',
        displayName: '機構代碼',
        length: '50',
        defaultValue: 'd',
        codeTable: 'ORG',
        isPrimaryKey: false,
        isForeignKey: false,
        isUnique: false,
        isNullable: false,
        order: 0,
      },
      SYSTEM,
    )
    const payload = await captureWhiteboardState(wb.id)
    await createWhiteboardSnapshot({
      whiteboardId: wb.id,
      label: 'v1',
      createdByUserId: user.id,
      isAuto: false,
      payload,
    })
    await updateColumn(
      (await findColumnsByTableId(table.id))[0].id,
      { displayName: 'changed', length: '1' },
      SYSTEM,
    )
    await restoreWhiteboardFromSnapshot(wb.id, payload, SYSTEM)
    const [t] = await findDiagramTablesByWhiteboardId(wb.id)
    expect(t.displayName).toBe('機構檔')
    const [c] = await findColumnsByTableId(t.id)
    expect(c).toMatchObject({
      displayName: '機構代碼',
      length: '50',
      defaultValue: 'd',
      codeTable: 'ORG',
    })
  })

  it('lists a changed field in the schema diff', async () => {
    const { wb, table } = await setup()
    const col = await createColumn(
      {
        tableId: table.id,
        name: 'OUID',
        dataType: 'nvarchar',
        length: '50',
        isPrimaryKey: false,
        isForeignKey: false,
        isUnique: false,
        isNullable: false,
        order: 0,
      },
      SYSTEM,
    )
    const before = await captureWhiteboardState(wb.id)
    await updateColumn(col.id, { length: '60' }, SYSTEM)
    const after = await captureWhiteboardState(wb.id)
    const diff = diffBoards(before as any, after as any)
    const fields = diff.changed.flatMap((e) => e.fields.map((f) => f.field))
    expect(fields).toContain('length')
  })
})
