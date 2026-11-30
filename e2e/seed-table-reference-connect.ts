// e2e/seed-table-reference-connect.ts
// Seed for e2e/table-reference-connect.spec.ts. Run under BUN:
// `bun run e2e/seed-table-reference-connect.ts`.
//
// Local board: two reference nodes (orders, customers) and a real `invoices`
// table. `orders` carries a DEAD stub column ("IsRequired", sourceColumnId
// NULL) — the leftover a column created directly on a reference leaves behind.
// Two relationships already exist: invoices.id -> orders.id (live stub) and
// invoices.id -> orders.IsRequired (dead stub). A retarget that keeps the live
// columns therefore deletes exactly ONE relationship.
//
// Idempotent: deletes and recreates both boards. Needs e2e/seed.ts first.
import './busy-report'
import { Database } from 'bun:sqlite'
import { IDS } from './fixtures'

const DB_PATH =
  process.env.E2E_DB_PATH ?? new URL('../data/app.db', import.meta.url).pathname

const db = new Database(DB_PATH)
db.exec('PRAGMA foreign_keys = ON')
db.exec('PRAGMA busy_timeout = 30000')
const now = Date.now()

for (const id of [IDS.rcLocalWhiteboard, IDS.rcSourceWhiteboard]) {
  db.query('DELETE FROM "Whiteboard" WHERE id = ?').run(id)
}

function board(id: string, name: string) {
  db.query(
    'INSERT INTO "Whiteboard" (id, name, projectId, folderId, canvasState, textSource, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?)',
  ).run(id, name, IDS.project, null, null, null, now, now)
}

function table(
  id: string,
  whiteboardId: string,
  name: string,
  x: number,
  y: number,
  source?: { whiteboardId: string; tableId: string },
) {
  db.query(
    'INSERT INTO "DiagramTable" (id, whiteboardId, name, description, positionX, positionY, width, height, sourceWhiteboardId, sourceTableId, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    id,
    whiteboardId,
    name,
    null,
    x,
    y,
    240,
    null,
    source?.whiteboardId ?? null,
    source?.tableId ?? null,
    now,
    now,
  )
}

function col(
  id: string,
  tableId: string,
  name: string,
  dataType: string,
  pk: number,
  order: number,
  sourceColumnId: string | null = null,
) {
  db.query(
    'INSERT INTO "Column" (id, tableId, name, dataType, isPrimaryKey, isForeignKey, isUnique, isNullable, "order", sourceColumnId, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    id,
    tableId,
    name,
    dataType,
    pk,
    0,
    0,
    pk ? 0 : 1,
    order,
    sourceColumnId,
    now,
    now,
  )
}

function relationship(
  id: string,
  sourceTableId: string,
  targetTableId: string,
  sourceColumnId: string,
  targetColumnId: string,
) {
  db.query(
    'INSERT INTO "Relationship" (id, whiteboardId, sourceTableId, targetTableId, sourceColumnId, targetColumnId, cardinality, label, routingPoints, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    id,
    IDS.rcLocalWhiteboard,
    sourceTableId,
    targetTableId,
    sourceColumnId,
    targetColumnId,
    'ONE_TO_MANY',
    null,
    null,
    now,
    now,
  )
}

board(IDS.rcLocalWhiteboard, 'E2E RefRef Local')
board(IDS.rcSourceWhiteboard, 'E2E RefRef Source')

table(IDS.rcOrdersTable, IDS.rcSourceWhiteboard, 'orders', 100, 100)
col(IDS.rcOrdersId, IDS.rcOrdersTable, 'id', 'UUID', 1, 0)
col(IDS.rcOrdersCustomerId, IDS.rcOrdersTable, 'customer_id', 'UUID', 0, 1)
table(IDS.rcCustomersTable, IDS.rcSourceWhiteboard, 'customers', 500, 100)
col(IDS.rcCustomersId, IDS.rcCustomersTable, 'id', 'UUID', 1, 0)
col(IDS.rcCustomersName, IDS.rcCustomersTable, 'name', 'string', 0, 1)

const source = (tableId: string) => ({
  whiteboardId: IDS.rcSourceWhiteboard,
  tableId,
})
table(
  IDS.rcRefOrders,
  IDS.rcLocalWhiteboard,
  'orders',
  100,
  100,
  source(IDS.rcOrdersTable),
)
col(IDS.rcStubOrdersId, IDS.rcRefOrders, 'id', 'UUID', 1, 0, IDS.rcOrdersId)
col(
  IDS.rcStubOrdersCustomerId,
  IDS.rcRefOrders,
  'customer_id',
  'UUID',
  0,
  1,
  IDS.rcOrdersCustomerId,
)
col(IDS.rcStubOrdersDead, IDS.rcRefOrders, 'IsRequired', 'boolean', 0, 2, null)
table(
  IDS.rcRefCustomers,
  IDS.rcLocalWhiteboard,
  'customers',
  1200,
  100,
  source(IDS.rcCustomersTable),
)
col(
  IDS.rcStubCustomersId,
  IDS.rcRefCustomers,
  'id',
  'UUID',
  1,
  0,
  IDS.rcCustomersId,
)
col(
  IDS.rcStubCustomersName,
  IDS.rcRefCustomers,
  'name',
  'string',
  0,
  1,
  IDS.rcCustomersName,
)

table(IDS.rcInvoicesTable, IDS.rcLocalWhiteboard, 'invoices', 100, 600)
col(IDS.rcInvoicesId, IDS.rcInvoicesTable, 'id', 'UUID', 1, 0)

relationship(
  '91000000-0000-4000-8000-0000000000a1',
  IDS.rcInvoicesTable,
  IDS.rcRefOrders,
  IDS.rcInvoicesId,
  IDS.rcStubOrdersId,
)
relationship(
  '91000000-0000-4000-8000-0000000000a2',
  IDS.rcInvoicesTable,
  IDS.rcRefOrders,
  IDS.rcInvoicesId,
  IDS.rcStubOrdersDead,
)

console.log(`[e2e seed] ref-to-ref ok — local ${IDS.rcLocalWhiteboard}`)
