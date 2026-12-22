// e2e/seed-table-definition.ts
// Deterministic seed for e2e/table-definition-export.spec.ts. Run under BUN:
// `bun run e2e/seed-table-definition.ts`. Idempotent — wipes and recreates a
// dedicated project (IDS.tdefProject, named THIS) owned by IDS.user, with one
// ERD board "Table Definition ERD" holding the THOU (機構檔) and SCRole
// (角色檔) tables. Their columns come from e2e/table-definition-fixtures.ts.
// The first column of each table is the primary key.
import './busy-report'
import { Database } from 'bun:sqlite'
import { IDS } from './fixtures'
import {
  DEFINITION_PROJECT_NAME,
  SCROLE_COLUMNS,
  SCROLE_DISPLAY_NAME,
  SCROLE_GENERIC_COLUMNS,
  THOU_COLUMNS,
  THOU_DISPLAY_NAME,
} from './table-definition-fixtures'
import type { DefinitionFixtureColumn } from './table-definition-fixtures'

const DB_PATH =
  process.env.E2E_DB_PATH ?? new URL('../data/app.db', import.meta.url).pathname

const db = new Database(DB_PATH)
db.exec('PRAGMA foreign_keys = ON')
db.exec('PRAGMA busy_timeout = 30000')
const now = Date.now()

db.query('DELETE FROM "Project" WHERE id = ?').run(IDS.tdefProject)
db.query(
  'INSERT INTO "Project" (id, name, description, createdAt, updatedAt, ownerId) VALUES (?,?,?,?,?,?)',
).run(
  IDS.tdefProject,
  DEFINITION_PROJECT_NAME,
  'table definition export e2e',
  now,
  now,
  IDS.user,
)
db.query(
  'INSERT INTO "ProjectMember" (id, projectId, userId, role, createdAt, updatedAt) VALUES (?,?,?,?,?,?)',
).run(crypto.randomUUID(), IDS.tdefProject, IDS.user, 'ADMIN', now, now)

db.query(
  'INSERT INTO "Whiteboard" (id, name, projectId, folderId, canvasState, textSource, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?)',
).run(
  IDS.tdefBoard,
  'Table Definition ERD',
  IDS.tdefProject,
  null,
  null,
  null,
  now,
  now,
)

function table(
  id: string,
  name: string,
  displayName: string,
  x: number,
  columns: Array<DefinitionFixtureColumn>,
) {
  db.query(
    'INSERT INTO "DiagramTable" (id, whiteboardId, name, displayName, description, positionX, positionY, width, height, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    id,
    IDS.tdefBoard,
    name,
    displayName,
    null,
    x,
    160,
    null,
    null,
    now,
    now,
  )
  columns.forEach((c, order) => {
    const isPk = order === 0
    db.query(
      'INSERT INTO "Column" (id, tableId, name, dataType, isPrimaryKey, isForeignKey, isUnique, isNullable, description, displayName, "length", defaultValue, codeTable, "order", createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    ).run(
      crypto.randomUUID(),
      id,
      c.name,
      c.type,
      isPk ? 1 : 0,
      0,
      0,
      isPk ? 0 : 1,
      c.description ?? null,
      c.displayName,
      c.length ?? null,
      c.defaultValue ?? null,
      c.codeTable ?? null,
      order,
      now,
      now,
    )
  })
}

table(IDS.tdefThou, 'THOU', THOU_DISPLAY_NAME, 120, THOU_COLUMNS)
table(IDS.tdefScrole, 'SCRole', SCROLE_DISPLAY_NAME, 700, [
  ...SCROLE_COLUMNS,
  ...SCROLE_GENERIC_COLUMNS,
])

db.close()
console.log(`[e2e seed] table definition ok — whiteboard ${IDS.tdefBoard}`)
