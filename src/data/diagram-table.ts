// src/data/diagram-table.ts
// Data access layer for DiagramTable entity

import { createTableSchema, updateTableSchema } from './schema'
import { cascadeSourceColumnIds, syncForeignKeyFlag } from './column'
import {
  claimClientId,
  isUniqueViolation,
  refuseTakenIdAfterInsertError,
} from './already-exists'
import type { CreateTable, UpdateTable } from './schema'
import type { Column, DiagramTable, Relationship } from './models'
import type { ChangeContext } from '@/lib/schema-changelog'
import {
  db,
  insert,
  mapColumn,
  mapDiagramTable,
  mapRelationship,
  nowMs,
  transaction,
  update,
} from '@/db'
import {
  ensureBatch,
  eventRow,
  recordChange,
  recordUpdate,
  relationshipDisplayName,
} from '@/lib/schema-changelog'

export const TABLE_EVENT_FIELDS = [
  'name',
  'description',
  'displayName',
  'positionX',
  'positionY',
  'width',
  'height',
] as const

function readTable(id: string): DiagramTable | null {
  return mapDiagramTable(
    db.prepare('SELECT * FROM "DiagramTable" WHERE "id" = ?').get(id),
  )
}

/**
 * DiagramTable with columns and relationships
 */
export type DiagramTableWithRelations = DiagramTable & {
  columns: Array<Column>
  outgoingRelationships: Array<Relationship>
  incomingRelationships: Array<Relationship>
}

/**
 * Assemble the nested include shape for a single table:
 *   columns (ordered by "order" asc), outgoing + incoming relationships.
 */
function attachTableRelations(table: DiagramTable): DiagramTableWithRelations {
  const columns = db
    .prepare('SELECT * FROM "Column" WHERE "tableId" = ? ORDER BY "order" ASC')
    .all(table.id)
    .map((r) => mapColumn(r)!)
  const outgoingRelationships = db
    .prepare('SELECT * FROM "Relationship" WHERE "sourceTableId" = ?')
    .all(table.id)
    .map((r) => mapRelationship(r)!)
  const incomingRelationships = db
    .prepare('SELECT * FROM "Relationship" WHERE "targetTableId" = ?')
    .all(table.id)
    .map((r) => mapRelationship(r)!)
  return { ...table, columns, outgoingRelationships, incomingRelationships }
}

/**
 * Create a new table. A given `id` is stored as the table's id; an id any
 * table already has is refused and never overwritten (see already-exists.ts
 * for what the caller is told).
 * @param data - Table creation data (validated with Zod)
 * @returns Created table
 * @throws Error if validation fails or database operation fails
 */
export async function createDiagramTable(
  data: CreateTable,
  ctx: ChangeContext,
): Promise<DiagramTable> {
  // Validate input with Zod schema
  const validated = createTableSchema.parse(data)
  const { id, claim } = claimClientId('DiagramTable', 'table', validated)

  try {
    const ts = nowMs()
    return transaction(() => {
      insert('DiagramTable', {
        id,
        whiteboardId: validated.whiteboardId,
        name: validated.name,
        description: validated.description ?? null,
        displayName: validated.displayName || null,
        positionX: validated.positionX ?? null,
        positionY: validated.positionY ?? null,
        width: validated.width ?? null,
        height: validated.height ?? null,
        createdAt: ts,
        updatedAt: ts,
      })
      const created = readTable(id)!
      recordChange(ctx, {
        category: 'schema',
        entityType: 'table',
        action: 'create',
        entityId: id,
        entityName: created.name,
        tableId: id,
        tableName: created.name,
        after: eventRow(created),
      })
      return created
    })
  } catch (error) {
    refuseTakenIdAfterInsertError(error, claim)
    refuseTakenTableName(error, validated.whiteboardId, validated.name)
    throw new Error(
      `Failed to create table: ${error instanceof Error ? error.message : 'Unknown error'}`,
    )
  }
}

/**
 * A create was refused because the whiteboard already has a table with that
 * name. The `code` makes `clientErrorMessage` pass the message through, so the
 * caller learns which name to change. The caller can edit this whiteboard, so
 * the name of a table on it reveals nothing the caller cannot read.
 */
export class DuplicateTableNameError extends Error {
  readonly code = 'DUPLICATE_NAME' as const

  constructor(name: string) {
    super(`A table named "${name}" already exists on this whiteboard`)
    this.name = 'DuplicateTableNameError'
  }
}

/**
 * After an insert failed: refuse the create with DuplicateTableNameError when
 * the failure is a UNIQUE violation and the whiteboard now has a table with
 * that name. Like `refuseTakenIdAfterInsertError`, it reads the row instead of
 * parsing which index failed.
 */
function refuseTakenTableName(
  error: unknown,
  whiteboardId: string,
  name: string,
): void {
  if (!isUniqueViolation(error)) return
  const taken = db
    .prepare(
      'SELECT 1 AS "x" FROM "DiagramTable" WHERE "whiteboardId" = ? AND "name" = ?',
    )
    .get(whiteboardId, name)
  if (taken != null) throw new DuplicateTableNameError(name)
}

/**
 * Find all tables in a whiteboard
 * @param whiteboardId - Whiteboard UUID
 * @returns Array of tables in the whiteboard
 */
export async function findDiagramTablesByWhiteboardId(
  whiteboardId: string,
): Promise<Array<DiagramTable>> {
  try {
    return db
      .prepare(
        'SELECT * FROM "DiagramTable" WHERE "whiteboardId" = ? ORDER BY "createdAt" ASC',
      )
      .all(whiteboardId)
      .map((r) => mapDiagramTable(r)!)
  } catch (error) {
    throw new Error(
      `Failed to fetch tables: ${error instanceof Error ? error.message : 'Unknown error'}`,
    )
  }
}

/**
 * Find all tables in a whiteboard with columns and relationships
 * @param whiteboardId - Whiteboard UUID
 * @returns Array of tables with columns and relationships
 */
export async function findDiagramTablesByWhiteboardIdWithRelations(
  whiteboardId: string,
): Promise<Array<DiagramTableWithRelations>> {
  try {
    const tables = db
      .prepare(
        'SELECT * FROM "DiagramTable" WHERE "whiteboardId" = ? ORDER BY "createdAt" ASC',
      )
      .all(whiteboardId)
      .map((r) => mapDiagramTable(r)!)
    return tables.map((table) => attachTableRelations(table))
  } catch (error) {
    throw new Error(
      `Failed to fetch tables with relations: ${error instanceof Error ? error.message : 'Unknown error'}`,
    )
  }
}

/**
 * Find a table by ID
 * @param id - Table UUID
 * @returns Table or null if not found
 */
export async function findDiagramTableById(
  id: string,
): Promise<DiagramTable | null> {
  try {
    return mapDiagramTable(
      db.prepare('SELECT * FROM "DiagramTable" WHERE "id" = ?').get(id),
    )
  } catch (error) {
    throw new Error(
      `Failed to fetch table: ${error instanceof Error ? error.message : 'Unknown error'}`,
    )
  }
}

/**
 * Find a table by ID with columns and relationships
 * @param id - Table UUID
 * @returns Table with columns and relationships or null if not found
 */
export async function findDiagramTableByIdWithRelations(
  id: string,
): Promise<DiagramTableWithRelations | null> {
  try {
    const table = mapDiagramTable(
      db.prepare('SELECT * FROM "DiagramTable" WHERE "id" = ?').get(id),
    )
    if (!table) return null
    return attachTableRelations(table)
  } catch (error) {
    throw new Error(
      `Failed to fetch table with relations: ${error instanceof Error ? error.message : 'Unknown error'}`,
    )
  }
}

/** Write `values` to a table and record what changed, in one transaction. */
function writeTableUpdate(
  id: string,
  values: Record<string, unknown>,
  ctx: ChangeContext,
): DiagramTable {
  return transaction(() => {
    const before = readTable(id)
    update('DiagramTable', id, values)
    const after = readTable(id)!
    if (before) {
      recordUpdate(
        ctx,
        {
          entityType: 'table',
          entityId: id,
          entityName: after.name,
          tableId: id,
          tableName: after.name,
        },
        before,
        after,
        TABLE_EVENT_FIELDS,
      )
    }
    return after
  })
}

/**
 * Update a table
 * @param id - Table UUID
 * @param data - Partial table data to update (validated with Zod)
 * @returns Updated table
 * @throws Error if table not found or validation fails
 */
export async function updateDiagramTable(
  id: string,
  data: UpdateTable,
  ctx: ChangeContext,
): Promise<DiagramTable> {
  // Validate input with Zod schema
  const validated = updateTableSchema.parse(data)

  try {
    const values: Record<string, unknown> = { updatedAt: nowMs() }
    if (validated.name !== undefined) values.name = validated.name
    if (validated.description !== undefined)
      values.description = validated.description
    if (validated.displayName !== undefined)
      values.displayName = validated.displayName || null
    if (validated.positionX !== undefined)
      values.positionX = validated.positionX
    if (validated.positionY !== undefined)
      values.positionY = validated.positionY
    if (validated.width !== undefined) values.width = validated.width
    if (validated.height !== undefined) values.height = validated.height
    return writeTableUpdate(id, values, ctx)
  } catch (error) {
    // Mirrors the create path: a unique violation is a duplicate name only
    // when another table on this whiteboard really holds that name.
    if (validated.name !== undefined && isUniqueViolation(error)) {
      const taken = db
        .prepare(
          `SELECT 1 AS "x" FROM "DiagramTable"
           WHERE "whiteboardId" = (SELECT "whiteboardId" FROM "DiagramTable" WHERE "id" = ?)
             AND "name" = ? AND "id" <> ?`,
        )
        .get(id, validated.name, id)
      if (taken != null) throw new DuplicateTableNameError(validated.name)
    }
    throw new Error(
      `Failed to update table: ${error instanceof Error ? error.message : 'Unknown error'}`,
    )
  }
}

/**
 * Update table position (for drag-and-drop)
 * @param id - Table UUID
 * @param positionX - New X coordinate
 * @param positionY - New Y coordinate
 * @returns Updated table
 */
export async function updateDiagramTablePosition(
  id: string,
  positionX: number,
  positionY: number,
  ctx: ChangeContext,
): Promise<DiagramTable> {
  try {
    return writeTableUpdate(
      id,
      { positionX, positionY, updatedAt: nowMs() },
      ctx,
    )
  } catch (error) {
    throw new Error(
      `Failed to update table position: ${error instanceof Error ? error.message : 'Unknown error'}`,
    )
  }
}

/**
 * Atomically initialize table position using a first-write-wins conditional UPDATE.
 *
 * Runs: UPDATE "DiagramTable" SET positionX=?, positionY=?, updatedAt=?
 *       WHERE id=? AND positionX IS NULL
 *
 * This eliminates the TOCTOU window that exists when a read-then-write pattern is
 * used across an async gap: two concurrent socket handlers can both observe
 * positionX=null on the read, but only the first UPDATE that reaches SQLite will
 * match the WHERE clause and change a row (changes=1). The second will match no
 * rows (changes=0) and leave the winner's value intact.
 *
 * @param id - Table UUID
 * @param positionX - X coordinate to write if positionX is currently NULL
 * @param positionY - Y coordinate to write if positionY is currently NULL
 * @returns { changes: 1 if this caller won the race (row updated), 0 if already set;
 *            row: current authoritative DiagramTable row (or null if id not found) }
 */
export async function initDiagramTablePosition(
  id: string,
  positionX: number,
  positionY: number,
  ctx: ChangeContext,
): Promise<{ changes: number; row: DiagramTable | null }> {
  try {
    const ts = nowMs()
    return transaction(() => {
      const result = db
        .prepare(
          `UPDATE "DiagramTable" SET "positionX" = ?, "positionY" = ?, "updatedAt" = ? WHERE "id" = ? AND "positionX" IS NULL`,
        )
        .run(positionX, positionY, ts, id) as { changes: number }
      const row = readTable(id)
      if (result.changes > 0 && row) {
        recordChange(ctx, {
          category: 'layout',
          entityType: 'table',
          action: 'move',
          entityId: id,
          entityName: row.name,
          tableId: id,
          tableName: row.name,
          before: { positionX: null, positionY: null },
          after: { positionX, positionY },
        })
      }
      return { changes: result.changes, row }
    })
  } catch (error) {
    throw new Error(
      `Failed to initialize table position: ${error instanceof Error ? error.message : 'Unknown error'}`,
    )
  }
}

/**
 * Delete a table (cascade deletes all columns and relationships)
 * @param id - Table UUID
 * @returns Deleted table
 * @throws Error if table not found
 */
export async function deleteDiagramTable(
  id: string,
  ctx: ChangeContext,
): Promise<DiagramTable> {
  try {
    return transaction(() => {
      const existing = readTable(id)
      if (!existing) throw new Error('Table not found')
      const batchCtx = ensureBatch(ctx, 'table-delete')
      const columns = db
        .prepare('SELECT * FROM "Column" WHERE "tableId" = ? ORDER BY "order"')
        .all(id)
        .map((r) => mapColumn(r)!)
      const relationships = db
        .prepare(
          'SELECT * FROM "Relationship" WHERE "sourceTableId" = ? OR "targetTableId" = ?',
        )
        .all(id, id)
        .map((r) => mapRelationship(r)!)
      const own = { tableId: id, tableName: existing.name }
      for (const relationship of relationships) {
        recordChange(batchCtx, {
          category: 'schema',
          entityType: 'relationship',
          action: 'delete',
          entityId: relationship.id,
          entityName: relationshipDisplayName(relationship),
          ...own,
          before: eventRow(relationship),
        })
      }
      for (const column of columns) {
        recordChange(batchCtx, {
          category: 'schema',
          entityType: 'column',
          action: 'delete',
          entityId: column.id,
          entityName: column.name,
          ...own,
          before: eventRow(column),
        })
      }
      recordChange(batchCtx, {
        category: 'schema',
        entityType: existing.sourceTableId ? 'reference' : 'table',
        action: 'delete',
        entityId: id,
        entityName: existing.name,
        ...own,
        before: eventRow(existing),
      })
      const survivingSources = cascadeSourceColumnIds({ tableId: id })
      db.prepare('DELETE FROM "DiagramTable" WHERE "id" = ?').run(id)
      for (const sourceId of survivingSources)
        syncForeignKeyFlag(sourceId, batchCtx)
      return existing
    })
  } catch (error) {
    throw new Error(
      `Failed to delete table: ${error instanceof Error ? error.message : 'Unknown error'}`,
    )
  }
}
