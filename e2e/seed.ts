// e2e/seed.ts
// Deterministic seed for the version-history Playwright suite. Run under BUN
// (needs bun:sqlite): `bun run e2e/seed.ts`. Idempotent — keeps the e2e user row
// (and its sessions) and recreates its project/whiteboard so every run starts from a known
// 2-table diagram (users + orders + a relationship + an area).
//
// Password hashing is replicated inline from src/lib/auth/password.ts
// (SHA-256 pre-hash → bcrypt cost 12) rather than imported, to keep this
// script free of app path-alias resolution.
import './busy-report'
import { createHash } from 'node:crypto'
import { Database } from 'bun:sqlite'
import bcrypt from 'bcryptjs'
import { E2E_USER, IDS } from './fixtures'

const DB_PATH =
  process.env.E2E_DB_PATH ?? new URL('../data/app.db', import.meta.url).pathname

async function hashPassword(password: string): Promise<string> {
  const sha256 = createHash('sha256').update(password).digest('hex')
  return bcrypt.hash(sha256, 12)
}

const db = new Database(DB_PATH)
// SQLite defaults foreign_keys OFF per-connection; enable so the cleanup
// DELETEs below cascade to ProjectMember / Whiteboard / tables like the app's
// own connection (src/db.ts) does.
db.exec('PRAGMA foreign_keys = ON')
// The live dev server holds its own WAL writer against this same file,
// so a seed run concurrent with it hits SQLITE_BUSY immediately without
// this. busy_timeout makes SQLite retry internally instead of throwing —
// seed-shapes.ts already documents the identical failure.
db.exec('PRAGMA busy_timeout = 30000')
const now = Date.now()

// Keep the fixed e2e user row (IDS.user): deleting it cascades its Session rows
// and kills the shared storageState login for every spec that runs afterwards.
// A stale user with the same username/email but another id is removed instead.
db.query(
  'DELETE FROM "User" WHERE (username = ? OR email = ?) AND id <> ?',
).run(E2E_USER.username, E2E_USER.email, IDS.user)
// Reset the e2e user's data: its projects cascade to whiteboards/tables/….
db.query('DELETE FROM "Project" WHERE ownerId = ?').run(IDS.user)
// Defensive: leftover rows on the fixed ids with foreign_keys OFF.
db.query('DELETE FROM "ProjectMember" WHERE projectId = ? OR userId = ?').run(
  IDS.project,
  IDS.user,
)
db.query('DELETE FROM "Project" WHERE id = ?').run(IDS.project)

const passwordHash = await hashPassword(E2E_USER.password)
const hasUser = db.query('SELECT id FROM "User" WHERE id = ?').get(IDS.user)
if (hasUser) {
  db.query(
    'UPDATE "User" SET username = ?, email = ?, passwordHash = ?, updatedAt = ? WHERE id = ?',
  ).run(E2E_USER.username, E2E_USER.email, passwordHash, now, IDS.user)
} else {
  db.query(
    'INSERT INTO "User" (id, username, email, passwordHash, createdAt, updatedAt) VALUES (?,?,?,?,?,?)',
  ).run(IDS.user, E2E_USER.username, E2E_USER.email, passwordHash, now, now)
}

db.query(
  'INSERT INTO "Project" (id, name, description, createdAt, updatedAt, ownerId) VALUES (?,?,?,?,?,?)',
).run(IDS.project, 'E2E Project', 'version-history e2e', now, now, IDS.user)

db.query(
  'INSERT INTO "ProjectMember" (id, projectId, userId, role, createdAt, updatedAt) VALUES (?,?,?,?,?,?)',
).run(crypto.randomUUID(), IDS.project, IDS.user, 'ADMIN', now, now)

db.query(
  'INSERT INTO "Whiteboard" (id, name, projectId, folderId, canvasState, textSource, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?)',
).run(IDS.whiteboard, 'E2E ERD', IDS.project, null, null, null, now, now)

db.query(
  'INSERT INTO "DiagramTable" (id, whiteboardId, name, description, positionX, positionY, width, height, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?)',
).run(
  IDS.usersTable,
  IDS.whiteboard,
  'users',
  'app users',
  120,
  120,
  240,
  160,
  now,
  now,
)
db.query(
  'INSERT INTO "DiagramTable" (id, whiteboardId, name, description, positionX, positionY, width, height, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?)',
).run(
  IDS.ordersTable,
  IDS.whiteboard,
  'orders',
  'customer orders',
  520,
  320,
  240,
  160,
  now,
  now,
)

const col = (
  cid: string,
  tid: string,
  name: string,
  type: string,
  pk: number,
  fk: number,
  ord: number,
  description: string | null = null,
) =>
  db
    .query(
      'INSERT INTO "Column" (id, tableId, name, dataType, isPrimaryKey, isForeignKey, isUnique, isNullable, description, "order", createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    )
    .run(cid, tid, name, type, pk, fk, 0, 0, description, ord, now, now)
col(IDS.usersId, IDS.usersTable, 'id', 'UUID', 1, 0, 0)
col(
  IDS.usersEmail,
  IDS.usersTable,
  'email',
  'VARCHAR',
  0,
  0,
  1,
  'Login email address',
)
col(IDS.ordersId, IDS.ordersTable, 'id', 'UUID', 1, 0, 0)
col(IDS.ordersUserId, IDS.ordersTable, 'user_id', 'UUID', 0, 1, 1)

db.query(
  'INSERT INTO "Relationship" (id, whiteboardId, sourceTableId, targetTableId, sourceColumnId, targetColumnId, cardinality, label, routingPoints, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
).run(
  IDS.relationship,
  IDS.whiteboard,
  IDS.ordersTable,
  IDS.usersTable,
  IDS.ordersUserId,
  IDS.usersId,
  'MANY_TO_ONE',
  'belongs to',
  null,
  now,
  now,
)

db.query(
  'INSERT INTO "Area" (id, whiteboardId, name, color, positionX, positionY, width, height, memberTableIds, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
).run(
  IDS.area,
  IDS.whiteboard,
  'Identity',
  '#8b5cf6',
  80,
  80,
  320,
  240,
  JSON.stringify([IDS.usersTable]),
  now,
  now,
)

// Remove any snapshots from a prior run so the list starts empty.
db.query('DELETE FROM "WhiteboardSnapshot" WHERE whiteboardId = ?').run(
  IDS.whiteboard,
)

// Remove any comments from a prior run (canvas-comments e2e, GH #110) so
// every run starts with an empty thread list. Defensive — the Project
// cascade-delete above already removes these via Comment's FK to
// Whiteboard, but the "leftover rows on the fixed ids" clause further up
// re-inserts the SAME whiteboard id without going through that cascade.
db.query('DELETE FROM "Comment" WHERE whiteboardId = ?').run(IDS.whiteboard)

// ── Dedicated board for the multi-select-drag suite (GH #111) ───────────────
// Isolated from the shared board above: that suite mutates positions + area
// membership, so it owns this board to avoid cross-spec pollution in either
// direction. Geometry mirrors the primary board exactly (users centered in
// the Identity area, orders well outside) so the suite's drag math holds.
db.query(
  'INSERT INTO "Whiteboard" (id, name, projectId, folderId, canvasState, textSource, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?)',
).run(IDS.mdWhiteboard, 'E2E Multi-Drag', IDS.project, null, null, null, now, now)
db.query(
  'INSERT INTO "DiagramTable" (id, whiteboardId, name, description, positionX, positionY, width, height, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?)',
).run(IDS.mdUsersTable, IDS.mdWhiteboard, 'users', 'app users', 120, 120, 240, 160, now, now)
db.query(
  'INSERT INTO "DiagramTable" (id, whiteboardId, name, description, positionX, positionY, width, height, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?)',
).run(IDS.mdOrdersTable, IDS.mdWhiteboard, 'orders', 'customer orders', 520, 320, 240, 160, now, now)
col(IDS.mdUsersId, IDS.mdUsersTable, 'id', 'UUID', 1, 0, 0)
col(IDS.mdUsersEmail, IDS.mdUsersTable, 'email', 'VARCHAR', 0, 0, 1)
col(IDS.mdOrdersId, IDS.mdOrdersTable, 'id', 'UUID', 1, 0, 0)
db.query(
  'INSERT INTO "Area" (id, whiteboardId, name, color, positionX, positionY, width, height, memberTableIds, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
).run(
  IDS.mdArea,
  IDS.mdWhiteboard,
  'Identity',
  '#8b5cf6',
  80,
  80,
  320,
  240,
  JSON.stringify([IDS.mdUsersTable]),
  now,
  now,
)

// ── Issue board with 100 numbers issued (issue-keys.spec.ts) ────────────────
// Key WID, nextNumber 101: every code on it renders three digits wide. The
// project cascade-delete above removes it on every re-seed. The "key" column
// is added here when the app has not booted against this database file yet
// (src/db.ts adds it, and a unique index on it, at boot).
if (
  !(
    db.query('PRAGMA table_info("IssueBoard")').all() as Array<{ name: string }>
  ).some((c) => c.name === 'key')
) {
  db.exec('ALTER TABLE "IssueBoard" ADD COLUMN "key" TEXT')
}
db.query(
  'INSERT INTO "IssueBoard" (id, name, projectId, folderId, key, nextNumber, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?)',
).run(
  IDS.issueWideBoard,
  'E2E Wide Codes',
  IDS.project,
  null,
  'WID',
  101,
  now,
  now,
)
db.query(
  'INSERT INTO "IssueState" (id, boardId, label, color, position, isDefault, isCompleted, createdAt) VALUES (?,?,?,?,?,?,?,?)',
).run(IDS.issueWideState, IDS.issueWideBoard, 'Todo', '#7aa2f7', 0, 1, 0, now)
for (const [id, number, title] of [
  [IDS.issueWideFirst, 1, 'Wide first issue'],
  [IDS.issueWideLast, 100, 'Wide hundredth issue'],
] as const) {
  db.query(
    'INSERT INTO "Issue" (id, boardId, number, title, notes, stateId, priority, source, createdById, createdAt, updatedAt, revision) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(
    id,
    IDS.issueWideBoard,
    number,
    title,
    '',
    IDS.issueWideState,
    0,
    'user',
    IDS.user,
    now,
    now,
    0,
  )
}

console.log(`[e2e seed] ok — whiteboard ${IDS.whiteboard}`)
