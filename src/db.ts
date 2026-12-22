// src/db.ts
// Raw SQLite data access — no ORM.
//
// The app's server functions run under TWO runtimes: Node.js in dev (Nitro
// node-worker) and Bun in prod (`server.prod.ts`). Neither built-in SQLite
// module works in both, so we pick the matching one at load time:
//   - Bun  -> `bun:sqlite`  (Database)
//   - Node -> `node:sqlite` (DatabaseSync, Node >= 22.5)
// Both expose a synchronous `prepare().get()/.all()/.run()` API, but they
// differ in what they return: bun:sqlite answers `get()` with no row with
// `null`, node:sqlite with `undefined`. Unit tests run on node:sqlite only, so
// `adaptDatabase` gives both drivers one return shape. See memory:
// project_sqlite_runtime_split.

import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { SCHEMA_SQL } from './data/schema-sql'
import { parseCanvasBoardSettings } from './data/canvas-board-settings'
import { DEFAULT_ELEMENT_STYLE } from './lib/canvas-engine/scene'
import { prefillIssueKey } from './lib/issue-board/issue-key'
import type {
  Area,
  CanvasBoard,
  CanvasBoardShareLink,
  CanvasElementRecord,
  CollaborationSession,
  Column,
  Comment,
  Connector,
  DiagramTable,
  Folder,
  IssueBoard,
  IssueLabelRecord,
  IssueStateRecord,
  JsonValue,
  PasswordResetToken,
  PersistedSnapshotPayload,
  Project,
  ProjectEmailInvite,
  ProjectInvite,
  ProjectMember,
  Relationship,
  Session,
  Shape,
  SignupToken,
  User,
  Whiteboard,
  WhiteboardShareLink,
  WhiteboardSnapshot,
} from './data/models'
import type {
  CanvasElementKind,
  CanvasElementProps,
  Cardinality,
  ConnectorStyle,
  ProjectRoleValue,
  ShapeKind,
  ShapeProps,
  ShapeStyle,
} from './data/schema'

const require = createRequire(import.meta.url)
const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined'

/** What a bun:sqlite or node:sqlite statement returns, before adaptation. */
export interface DriverStatement {
  get: (...params: Array<unknown>) => unknown
  all: (...params: Array<unknown>) => Array<unknown>
  run: (...params: Array<unknown>) => {
    changes: number | bigint
    lastInsertRowid: number | bigint
  }
}
interface DriverDatabase {
  prepare: (sql: string) => DriverStatement
  exec: (sql: string) => void
}

/** The statement surface the app uses: one return shape under both drivers. */
export interface SqliteStatement {
  /** The first row, or `undefined` when the query returns no row. */
  get: (...params: Array<unknown>) => Record<string, unknown> | undefined
  all: (...params: Array<unknown>) => Array<Record<string, unknown>>
  run: (...params: Array<unknown>) => RunResult
}
export interface RunResult {
  changes: number
  lastInsertRowid: number | bigint
}
export interface SqliteDatabase {
  prepare: (sql: string) => SqliteStatement
  exec: (sql: string) => void
}

/** Give a driver statement the app's return shape. */
export function adaptStatement(statement: DriverStatement): SqliteStatement {
  return {
    get: (...params) =>
      (statement.get(...params) ?? undefined) as
        Record<string, unknown> | undefined,
    all: (...params) =>
      statement.all(...params) as Array<Record<string, unknown>>,
    run: (...params) => {
      const result = statement.run(...params)
      return {
        changes: Number(result.changes),
        lastInsertRowid: result.lastInsertRowid,
      }
    },
  }
}

/** Give a driver connection the app's return shape. */
export function adaptDatabase(database: DriverDatabase): SqliteDatabase {
  return {
    prepare: (sql) => adaptStatement(database.prepare(sql)),
    exec: (sql) => database.exec(sql),
  }
}

function openDatabase(): SqliteDatabase {
  const path = resolveDbPath()
  // Ensure the parent directory exists (drivers create the file, not the dir).
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true })
  }
  if (isBun) {
    const { Database } = require('bun:sqlite')
    return adaptDatabase(new Database(path, { create: true }) as DriverDatabase)
  }
  const { DatabaseSync } = require('node:sqlite')
  return adaptDatabase(new DatabaseSync(path) as DriverDatabase)
}

function resolveDbPath(): string {
  const url = process.env.DATABASE_URL ?? 'file:./data/app.db'
  if (url.startsWith('file:')) return url.slice('file:'.length)
  return url
}

export const db: SqliteDatabase = openDatabase()

// Enforce foreign keys (cascade deletes) + better concurrency, then ensure the
// schema exists. CREATE TABLE/INDEX IF NOT EXISTS makes this a no-op on an
// already-populated database.
db.exec('PRAGMA foreign_keys = ON;')
db.exec('PRAGMA journal_mode = WAL;')
// WAL allows one writer at a time, and this file is genuinely written by more
// than one process: in dev the Vite process (node:sqlite) runs the server
// functions while server.dev.ts (bun:sqlite) runs the Socket.IO handlers, and
// the e2e seed scripts open their own connections on top. Without a busy
// timeout SQLite does not wait its turn — it throws SQLITE_BUSY ("database is
// locked") on the FIRST collision, which surfaces as a silently-reverted table
// drag ("Failed to update table position: database is locked") whenever a
// position save lands while the socket process happens to be writing.
// Every seed script in e2e/ already sets this for the same reason; the app's
// own connection was the one place still missing it.
db.exec('PRAGMA busy_timeout = 5000;')

// ── Migration: relax NOT NULL on DiagramTable.positionX/positionY ──────────
// The original schema had `"positionX" REAL NOT NULL` and `"positionY" REAL
// NOT NULL`. Client-side position resolution requires these columns to be
// nullable so MCP-created tables can be stored without a position until the
// first browser client measures and assigns one.
//
// SQLite does not support ALTER COLUMN, so we perform a table-rebuild migration
// under an EXCLUSIVE transaction. The migration is idempotent: it only runs when
// PRAGMA table_info("DiagramTable") still shows notnull=1 for positionX.
//
// Existing rows are copied unchanged (their current float values are preserved).
{
  const colInfo = db.prepare(`PRAGMA table_info("DiagramTable")`).all()
  const posXCol = colInfo.find((c) => c['name'] === 'positionX')
  if (posXCol && posXCol['notnull'] === 1) {
    // Columns are still NOT NULL — run the rebuild migration.
    //
    // CRITICAL: foreign keys MUST be disabled for a table-rebuild. With
    // foreign_keys=ON (set at startup above), `DROP TABLE "DiagramTable"`
    // performs an implicit DELETE of every row, which fires the ON DELETE
    // CASCADE on Column and Relationship and WIPES them. PRAGMA foreign_keys
    // is a no-op inside a transaction, so it must be toggled OUTSIDE the
    // BEGIN/COMMIT (see SQLite's documented 12-step ALTER TABLE procedure).
    db.exec('PRAGMA foreign_keys = OFF')
    db.exec('BEGIN EXCLUSIVE')
    try {
      db.exec(`
        CREATE TABLE "DiagramTable_v2" (
          "id" TEXT NOT NULL PRIMARY KEY,
          "whiteboardId" TEXT NOT NULL,
          "name" TEXT NOT NULL,
          "description" TEXT,
          "positionX" REAL,
          "positionY" REAL,
          "width" REAL,
          "height" REAL,
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" DATETIME NOT NULL,
          CONSTRAINT "DiagramTable_whiteboardId_fkey" FOREIGN KEY ("whiteboardId") REFERENCES "Whiteboard" ("id") ON DELETE CASCADE ON UPDATE CASCADE
        )
      `)
      db.exec(
        `INSERT INTO "DiagramTable_v2" ("id", "whiteboardId", "name", "description", "positionX", "positionY", "width", "height", "createdAt", "updatedAt") SELECT "id", "whiteboardId", "name", "description", "positionX", "positionY", "width", "height", "createdAt", "updatedAt" FROM "DiagramTable"`,
      )
      db.exec(`DROP TABLE "DiagramTable"`)
      db.exec(`ALTER TABLE "DiagramTable_v2" RENAME TO "DiagramTable"`)
      // Re-create indexes that reference DiagramTable.
      db.exec(
        `CREATE INDEX IF NOT EXISTS "DiagramTable_whiteboardId_idx" ON "DiagramTable"("whiteboardId")`,
      )
      db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS "DiagramTable_whiteboardId_name_key" ON "DiagramTable"("whiteboardId", "name")`,
      )
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      db.exec('PRAGMA foreign_keys = ON')
      throw new Error(
        `DiagramTable nullable-position migration failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    // Re-enable foreign keys and verify the rebuild left no dangling references
    // (Column.tableId / Relationship.* still point at the rebuilt rows since the
    // primary keys were copied unchanged).
    db.exec('PRAGMA foreign_keys = ON')
    const fkViolations = db.prepare('PRAGMA foreign_key_check').all()
    if (fkViolations.length > 0) {
      throw new Error(
        `DiagramTable nullable-position migration left ${fkViolations.length} FK violation(s)`,
      )
    }
  }
}

db.exec(SCHEMA_SQL)

/**
 * Add <column> to <table> with <ddl> (its type and constraints) when the table
 * exists without it. `CREATE TABLE IF NOT EXISTS` is a no-op on a deployed
 * database, so a column added to the schema later needs this. Idempotent, and a
 * missing table is left alone.
 */
export function addColumnIfMissing(
  database: SqliteDatabase,
  table: string,
  column: string,
  ddl: string,
): void {
  const columns = database
    .prepare(`PRAGMA table_info("${table}")`)
    .all() as Array<{ name: string }>
  if (columns.length > 0 && !columns.some((c) => c.name === column)) {
    database.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${ddl}`)
  }
}
// Additive column migration (mcp-oauth-open-cimd, 2026-08-19): OauthGrant
// gained `clientName` so /settings/connections can render without resolving
// each client over the network. CREATE TABLE IF NOT EXISTS above is a no-op
// on an existing database, so a deployed DB needs the explicit ADD COLUMN.
// Idempotent: guarded on table_info, and a nullable column needs no backfill.
addColumnIfMissing(db, 'OauthGrant', 'clientName', 'TEXT')

// Additive column migration (oauth-refresh-rotation-race, 2026-08-20):
// OauthRefreshToken gained `rotatedAt` so a legacy (random-string) token's
// replay inside the grace window is not treated as theft (see
// src/lib/oauth/tokens.ts; chain rows use `superseded` instead).
// CREATE TABLE IF NOT EXISTS above is a no-op on an existing database, so a
// deployed DB needs the explicit ADD COLUMN. Idempotent: guarded on
// table_info, and a nullable column needs no backfill (existing rotated=1
// rows simply have rotatedAt=NULL, which is treated as "outside the grace
// window" by the fix — safe, matches pre-fix behavior for anything rotated
// before this migration ran).
addColumnIfMissing(db, 'OauthRefreshToken', 'rotatedAt', 'INTEGER')

// Hermes round 23 (R23-S1): one row per login family, with a generation counter
// (gen), the generations answered inside the grace window with the time each was
// superseded (superseded) and the family's start (familyCreatedAt). NULL on a row
// written before this change, which stays a single legacy token until it expires
// (see src/lib/oauth/tokens.ts).
addColumnIfMissing(db, 'OauthRefreshToken', 'gen', 'INTEGER')
addColumnIfMissing(db, 'OauthRefreshToken', 'superseded', 'TEXT')
addColumnIfMissing(db, 'OauthRefreshToken', 'familyCreatedAt', 'INTEGER')
// Hermes round 24 (R24-S1): every row carries its app key, matched by equality.
addColumnIfMissing(db, 'OauthRefreshToken', 'appKey', 'TEXT')

/**
 * The app key of a row stored before the column existed: the origin of a client_id
 * that is an http(s) URL, whatever its form (a row written before CIMD ids had to be
 * canonical can hold https://h:443/x or https://h?x, which no later check
 * accepts but whose rows must still be revoked and counted), else the id itself.
 * An http id exists only under CIMD_TEST_ORIGINS (dev and tests); production holds none.
 */
function appKeyOfStoredClientId(clientId: string): string {
  try {
    const url = new URL(clientId)
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin
  } catch {
    // not a URL: a static or DCR id, keyed verbatim
  }
  return clientId
}

/** Fill appKey on every refresh-token row that has none. Idempotent; exported for tests. */
export function backfillRefreshTokenAppKeys(database: SqliteDatabase): void {
  const ids = database
    .prepare(
      `SELECT DISTINCT clientId FROM "OauthRefreshToken" WHERE appKey IS NULL`,
    )
    .all() as Array<{ clientId: string }>
  const setAppKey = database.prepare(
    `UPDATE "OauthRefreshToken" SET appKey = ? WHERE appKey IS NULL AND clientId = ?`,
  )
  for (const { clientId } of ids) {
    setAppKey.run(appKeyOfStoredClientId(clientId), clientId)
  }
}
backfillRefreshTokenAppKeys(db)

/**
 * Every chain row written by a build that kept no list of superseded generations
 * gets its previous generation recorded, at the time of that rotation, however long
 * ago it was: one that rotated moments before this build started has its straggler
 * answered for the rest of the grace window (not taken for theft), and an older
 * entry is ignored when it is read. Idempotent: only a row with no list is touched.
 * Exported for tests.
 */
export function carryOverRotationGrace(database: SqliteDatabase): void {
  database.exec(
    `UPDATE "OauthRefreshToken"
        SET superseded = json_array(json_array(gen - 1, rotatedAt))
      WHERE gen > 0 AND superseded IS NULL AND rotatedAt IS NOT NULL`,
  )
}
carryOverRotationGrace(db)

// Additive column migration (Hermes round 21, R21-S3): OauthClient gained
// `lastSeenAt`, set at /authorize so eviction leaves a client mid-consent alone.
// Nullable, no backfill: a NULL row is aged by createdAt alone.
addColumnIfMissing(db, 'OauthClient', 'lastSeenAt', 'INTEGER')

// Additive column migration (Hermes review, BLOCKER B3, board-undo tactical
// plan, 2026-08-25): `CanvasElement` gained `revision` in `schema-sql.ts`,
// but `CREATE TABLE IF NOT EXISTS` above is a no-op on an existing database
// — any `data/app.db` that predates this feature gets no `revision` column,
// and every canvas element write then throws `no such column: revision`
// (and `mapCanvasElement` reads it back as NaN). Mirrors the OauthGrant/
// OauthRefreshToken precedent immediately above: guarded on `table_info`,
// and `NOT NULL DEFAULT 0` needs no backfill — a pre-existing row simply
// starts at the schema's own default, exactly as a brand-new `CREATE TABLE`
// would have given it.
//
// Exported (unlike its two precedents) so a test can drive it directly
// against a rigged pre-migration table: every fresh `:memory:` test database
// already gets the column from `SCHEMA_SQL` above, so this guard's ALTER
// branch would otherwise never run under the test suite.
export function ensureCanvasElementRevisionColumn(
  database: SqliteDatabase,
): void {
  addColumnIfMissing(
    database,
    'CanvasElement',
    'revision',
    'INTEGER NOT NULL DEFAULT 0',
  )
}
ensureCanvasElementRevisionColumn(db)

// Additive column migration (canvas diagram style, 2026-11-02): `CanvasBoard`
// gained a nullable `settings` JSON column in `schema-sql.ts`. Mirrors
// `ensureCanvasElementRevisionColumn`: guarded on `table_info`, nullable so
// no backfill is needed — a NULL value reads as the default settings.
export function ensureCanvasBoardSettingsColumn(
  database: SqliteDatabase,
): void {
  const columns = database
    .prepare(`PRAGMA table_info("CanvasBoard")`)
    .all() as Array<{ name: string }>
  if (columns.length > 0 && !columns.some((c) => c.name === 'settings')) {
    database.exec(`ALTER TABLE "CanvasBoard" ADD COLUMN "settings" JSONB`)
  }
}
ensureCanvasBoardSettingsColumn(db)

// Additive column migration (image sanitizing, 2026-12-03): `CanvasAsset`
// gained a nullable `sanitizedAt` in `schema-sql.ts`. Mirrors
// `ensureCanvasElementRevisionColumn`. NULL is the right value for every
// existing row: it means "not re-encoded yet", and the boot pass in
// src/lib/canvas-asset/sanitize-stored.ts cleans those rows.
export function ensureCanvasAssetSanitizedAtColumn(
  database: SqliteDatabase,
): void {
  const columns = database
    .prepare(`PRAGMA table_info("CanvasAsset")`)
    .all() as Array<{ name: string }>
  if (columns.length > 0 && !columns.some((c) => c.name === 'sanitizedAt')) {
    database.exec(`ALTER TABLE "CanvasAsset" ADD COLUMN "sanitizedAt" INTEGER`)
  }
}
ensureCanvasAssetSanitizedAtColumn(db)

// Additive column migration (cross-file table references, LizMeter #83,
// 2026-09-09): `DiagramTable` gained `sourceWhiteboardId`/`sourceTableId` and
// `Column` gained `sourceColumnId` in `schema-sql.ts`. `CREATE TABLE IF NOT
// EXISTS` above is a no-op on an existing database, so a deployed DB needs the
// explicit ADD COLUMNs. Mirrors the `ensureCanvasElementRevisionColumn`
// precedent: guarded on `table_info`, nullable so no backfill is needed — an
// existing row is simply not a reference.
//
// This runs AFTER the DiagramTable nullable-position rebuild above, which
// re-creates the table from a hard-coded column list that predates these
// fields; the guard adds them back on that path too.
//
// These are deliberately plain columns, NOT foreign keys. A FK with ON DELETE
// CASCADE would mean deleting one whiteboard silently deletes reference nodes
// — and their relationships — on every other board in the project.
export function ensureTableReferenceColumns(database: SqliteDatabase): void {
  addColumnIfMissing(database, 'DiagramTable', 'sourceWhiteboardId', 'TEXT')
  addColumnIfMissing(database, 'DiagramTable', 'sourceTableId', 'TEXT')
  addColumnIfMissing(database, 'Column', 'sourceColumnId', 'TEXT')
}
ensureTableReferenceColumns(db)

// Additive column migration (issue keys, issue-tracking-board phase 8,
// 2026-12-16): `IssueBoard` gained `key` in `schema-sql.ts`. A database that
// already holds issue boards from earlier phases gets the column added, every
// board without a key is given its name-derived key (made unique within its
// project, oldest board first), and only then is the unique index created —
// creating it first would fail on a missing column. Idempotent: a second run
// finds nothing to add or backfill.
//
// Exported so a test can drive the ALTER branch against a rigged old table.
export function ensureIssueBoardKeyColumn(database: SqliteDatabase): void {
  const hasTable =
    database.prepare(`PRAGMA table_info("IssueBoard")`).all().length > 0
  if (!hasTable) return
  addColumnIfMissing(database, 'IssueBoard', 'key', 'TEXT')
  const unkeyed = database
    .prepare(
      `SELECT "id", "name", "projectId" FROM "IssueBoard"
       WHERE "key" IS NULL ORDER BY "createdAt" ASC, "id" ASC`,
    )
    .all() as Array<{ id: string; name: string; projectId: string }>
  if (unkeyed.length > 0) {
    const taken = new Map<string, Set<string>>()
    const used = (projectId: string): Set<string> => {
      let set = taken.get(projectId)
      if (!set) {
        set = new Set(
          (
            database
              .prepare(
                `SELECT "key" FROM "IssueBoard" WHERE "projectId" = ? AND "key" IS NOT NULL`,
              )
              .all(projectId) as Array<{ key: string }>
          ).map((r) => r.key),
        )
        taken.set(projectId, set)
      }
      return set
    }
    const setKey = database.prepare(
      `UPDATE "IssueBoard" SET "key" = ? WHERE "id" = ?`,
    )
    for (const board of unkeyed) {
      const set = used(board.projectId)
      const key = prefillIssueKey(board.name, set)
      set.add(key)
      setKey.run(key, board.id)
    }
  }
  database.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS "IssueBoard_projectId_key_key" ON "IssueBoard"("projectId", "key")`,
  )
}
ensureIssueBoardKeyColumn(db)

// Boards and folders filed under a folder of ANOTHER project. Before the
// create/update paths checked folder ownership (assertFolderInProject) a board
// could be put in a foreign folder; the navigator then showed it to that
// project's members and deleting the folder cascaded into it. Detach such rows
// to the project root. Nothing is deleted, and a second run finds nothing.
//
// Exported so a test can drive it against rigged rows.
export function detachCrossProjectFolderRefs(database: SqliteDatabase): void {
  for (const table of ['Whiteboard', 'CanvasBoard', 'IssueBoard'] as const) {
    database.exec(
      `UPDATE "${table}" SET "folderId" = NULL
       WHERE "folderId" IS NOT NULL
         AND "folderId" NOT IN (
           SELECT "id" FROM "Folder" WHERE "Folder"."projectId" = "${table}"."projectId"
         )`,
    )
  }
  database.exec(
    `UPDATE "Folder" SET "parentFolderId" = NULL
     WHERE "parentFolderId" IS NOT NULL
       AND "parentFolderId" NOT IN (
         SELECT "id" FROM "Folder" AS p WHERE p."projectId" = "Folder"."projectId"
       )`,
  )
}
detachCrossProjectFolderRefs(db)

// Additive column migration (table-definition export, 2026-11-24):
// `DiagramTable` gained `displayName`; `Column` gained `displayName`,
// `length`, `defaultValue` and `codeTable`. Same pattern as above: guarded on
// `table_info`, nullable so no backfill is needed. Runs after the DiagramTable
// rebuild, which re-creates that table from a column list that predates these.
export function ensureDefinitionFieldColumns(database: SqliteDatabase): void {
  const addMissing = (table: string, names: Array<string>): void => {
    const cols = database
      .prepare(`PRAGMA table_info("${table}")`)
      .all() as Array<{ name: string }>
    if (cols.length === 0) return
    for (const name of names) {
      if (!cols.some((c) => c.name === name)) {
        database.exec(`ALTER TABLE "${table}" ADD COLUMN "${name}" TEXT`)
      }
    }
  }
  addMissing('DiagramTable', ['displayName'])
  addMissing('Column', ['displayName', 'length', 'defaultValue', 'codeTable'])
}
ensureDefinitionFieldColumns(db)

// Backfill ownerless projects to a pre-designated account (by email), if it
// already exists. Runs once per process at DB-init time, before any HTTP
// request (and therefore before any registration, including
// first-user-migration's registration-time "assign to whoever registers
// first" fallback) — see src/lib/auth/owner-email-backfill.ts's module
// comment for the full ordering rationale.
//
// Deliberately a DYNAMIC import, not a static top-level one: this module
// (owner-email-backfill.ts) itself does `import { db, nowMs } from '@/db'`,
// which would make a static top-level import here a genuine circular
// dependency — each module needing the other's top-level bindings before
// either has finished initializing. That crashes with a real
// "Cannot access 'X' before initialization" TDZ error (confirmed
// empirically: it fires or not depending on which module a given test file
// happens to import first, i.e. it's load-order-dependent, not a
// theoretical concern). A dynamic import() defers evaluation until after
// this module's own top-level code — including `export const db = ...` —
// has already run, so by the time owner-email-backfill.ts's `import { db }`
// resolves, `db` is fully initialized.
import('./lib/auth/owner-email-backfill')
  .then(({ backfillOwnerlessProjectsByEmail }) =>
    backfillOwnerlessProjectsByEmail(),
  )
  .catch((err: unknown) => {
    console.error('[db] owner-email-backfill failed:', err)
  })

// ── Primitive helpers ────────────────────────────────────────────────────────

/** Generate a v4 UUID (server-side; node:crypto works over HTTP, unlike browser Web Crypto). */
export function genId(): string {
  return randomUUID()
}

/** Current time as unix-ms (the datetime storage format). */
export function nowMs(): number {
  return Date.now()
}

/**
 * Generic INSERT. `values` keys are column names; values must already be in
 * storage form (use toDbBool/toDbDate/toDbJson). Omit a key to leave it default.
 */
export function insert(table: string, values: Record<string, unknown>): void {
  const keys = Object.keys(values)
  const cols = keys.map((k) => `"${k}"`).join(', ')
  const placeholders = keys.map(() => '?').join(', ')
  db.prepare(`INSERT INTO "${table}" (${cols}) VALUES (${placeholders})`).run(
    ...keys.map((k) => values[k]),
  )
}

/**
 * Generic UPDATE by id. `values` keys are column names in storage form. A no-op
 * if `values` is empty. Returns the number of changed rows is not needed here.
 */
export function update(
  table: string,
  id: string,
  values: Record<string, unknown>,
): void {
  const keys = Object.keys(values)
  if (keys.length === 0) return
  const setClause = keys.map((k) => `"${k}" = ?`).join(', ')
  db.prepare(`UPDATE "${table}" SET ${setClause} WHERE "id" = ?`).run(
    ...keys.map((k) => values[k]),
    id,
  )
}

/**
 * Run a function inside a transaction; commits on success, rolls back on throw.
 * It takes the write lock up front (`BEGIN IMMEDIATE`): the writers read a row
 * and then write it, and a plain `BEGIN` that reads first fails at once with
 * "database is locked" when another process commits in between, because
 * `busy_timeout` does not apply to a read-to-write upgrade of a stale snapshot.
 */
export function transaction<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

// ── Value <-> storage converters (match Prisma's SQLite storage format) ──────
// Booleans stored as 0/1 INTEGER; datetimes as unix-ms INTEGER; JSON as TEXT.

export const toDbBool = (b: boolean): number => (b ? 1 : 0)
export const fromDbBool = (n: unknown): boolean => n === 1 || n === true

export const toDbDate = (d: Date | number): number =>
  typeof d === 'number' ? d : d.getTime()
export const fromDbDate = (n: unknown): Date => new Date(Number(n))

export const toDbJson = (v: unknown): string | null =>
  v === undefined || v === null ? null : JSON.stringify(v)
export const fromDbJson = (s: unknown): JsonValue | null => {
  if (s === null || s === undefined) return null
  if (typeof s !== 'string') return s as JsonValue
  try {
    return JSON.parse(s) as JsonValue
  } catch {
    return null
  }
}

// ── Row mappers: raw DB row -> typed model ───────────────────────────────────

type Row = Record<string, unknown> | undefined | null

export function mapUser(r: Row): User | null {
  if (!r) return null
  return {
    id: r.id as string,
    username: r.username as string,
    email: r.email as string,
    passwordHash: r.passwordHash as string,
    failedLoginAttempts: Number(r.failedLoginAttempts),
    lockedUntil: r.lockedUntil == null ? null : fromDbDate(r.lockedUntil),
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
  }
}

export function mapSession(r: Row): Session | null {
  if (!r) return null
  return {
    id: r.id as string,
    tokenHash: r.tokenHash as string,
    userId: r.userId as string,
    expiresAt: fromDbDate(r.expiresAt),
    createdAt: fromDbDate(r.createdAt),
  }
}

export function mapPasswordResetToken(r: Row): PasswordResetToken | null {
  if (!r) return null
  return {
    id: r.id as string,
    userId: r.userId as string,
    tokenHash: r.tokenHash as string,
    expiresAt: fromDbDate(r.expiresAt),
    usedAt: r.usedAt == null ? null : fromDbDate(r.usedAt),
    createdAt: fromDbDate(r.createdAt),
  }
}

export function mapSignupToken(r: Row): SignupToken | null {
  if (!r) return null
  return {
    id: r.id as string,
    email: r.email as string,
    username: r.username as string,
    redirectTo: (r.redirectTo as string | null) ?? null,
    tokenHash: r.tokenHash as string,
    expiresAt: fromDbDate(r.expiresAt),
    usedAt: r.usedAt == null ? null : fromDbDate(r.usedAt),
    createdAt: fromDbDate(r.createdAt),
  }
}

export function mapProjectMember(r: Row): ProjectMember | null {
  if (!r) return null
  return {
    id: r.id as string,
    projectId: r.projectId as string,
    userId: r.userId as string,
    role: r.role as ProjectRoleValue,
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
  }
}

export function mapProject(r: Row): Project | null {
  if (!r) return null
  return {
    id: r.id as string,
    name: r.name as string,
    description: (r.description as string | null) ?? null,
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
    ownerId: (r.ownerId as string | null) ?? null,
  }
}

export function mapProjectInvite(r: Row): ProjectInvite | null {
  if (!r) return null
  return {
    id: r.id as string,
    projectId: r.projectId as string,
    role: r.role as ProjectRoleValue,
    tokenHash: r.tokenHash as string,
    createdByUserId: r.createdByUserId as string,
    maxUses: r.maxUses == null ? null : Number(r.maxUses),
    usedCount: Number(r.usedCount),
    expiresAt: fromDbDate(r.expiresAt),
    revokedAt: r.revokedAt == null ? null : fromDbDate(r.revokedAt),
    createdAt: fromDbDate(r.createdAt),
  }
}

export function mapProjectEmailInvite(r: Row): ProjectEmailInvite | null {
  if (!r) return null
  return {
    id: r.id as string,
    projectId: r.projectId as string,
    email: r.email as string,
    role: r.role as ProjectRoleValue,
    tokenHash: r.tokenHash as string,
    invitedByUserId: r.invitedByUserId as string,
    expiresAt: fromDbDate(r.expiresAt),
    acceptedAt: r.acceptedAt == null ? null : fromDbDate(r.acceptedAt),
    revokedAt: r.revokedAt == null ? null : fromDbDate(r.revokedAt),
    createdAt: fromDbDate(r.createdAt),
  }
}

export function mapWhiteboardShareLink(r: Row): WhiteboardShareLink | null {
  if (!r) return null
  return {
    id: r.id as string,
    whiteboardId: r.whiteboardId as string,
    tokenHash: r.tokenHash as string,
    createdByUserId: r.createdByUserId as string,
    expiresAt: r.expiresAt == null ? null : fromDbDate(r.expiresAt),
    revokedAt: r.revokedAt == null ? null : fromDbDate(r.revokedAt),
    createdAt: fromDbDate(r.createdAt),
  }
}

export function mapCanvasBoardShareLink(r: Row): CanvasBoardShareLink | null {
  if (!r) return null
  return {
    id: r.id as string,
    canvasBoardId: r.canvasBoardId as string,
    tokenHash: r.tokenHash as string,
    createdByUserId: r.createdByUserId as string,
    expiresAt: r.expiresAt == null ? null : fromDbDate(r.expiresAt),
    revokedAt: r.revokedAt == null ? null : fromDbDate(r.revokedAt),
    createdAt: fromDbDate(r.createdAt),
  }
}

export function mapFolder(r: Row): Folder | null {
  if (!r) return null
  return {
    id: r.id as string,
    name: r.name as string,
    projectId: r.projectId as string,
    parentFolderId: (r.parentFolderId as string | null) ?? null,
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
  }
}

export function mapWhiteboard(r: Row): Whiteboard | null {
  if (!r) return null
  return {
    id: r.id as string,
    name: r.name as string,
    projectId: r.projectId as string,
    folderId: (r.folderId as string | null) ?? null,
    canvasState: fromDbJson(r.canvasState),
    textSource: (r.textSource as string | null) ?? null,
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
  }
}

export function mapDiagramTable(r: Row): DiagramTable | null {
  if (!r) return null
  return {
    id: r.id as string,
    whiteboardId: r.whiteboardId as string,
    name: r.name as string,
    description: (r.description as string | null) ?? null,
    displayName: (r.displayName as string | null) ?? null,
    positionX: r.positionX == null ? null : Number(r.positionX),
    positionY: r.positionY == null ? null : Number(r.positionY),
    width: r.width == null ? null : Number(r.width),
    height: r.height == null ? null : Number(r.height),
    sourceWhiteboardId: (r.sourceWhiteboardId as string | null) ?? null,
    sourceTableId: (r.sourceTableId as string | null) ?? null,
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
  }
}

export function mapColumn(r: Row): Column | null {
  if (!r) return null
  return {
    id: r.id as string,
    tableId: r.tableId as string,
    name: r.name as string,
    dataType: r.dataType as string,
    isPrimaryKey: fromDbBool(r.isPrimaryKey),
    isForeignKey: fromDbBool(r.isForeignKey),
    isUnique: fromDbBool(r.isUnique),
    isNullable: fromDbBool(r.isNullable),
    description: (r.description as string | null) ?? null,
    displayName: (r.displayName as string | null) ?? null,
    length: (r.length as string | null) ?? null,
    defaultValue: (r.defaultValue as string | null) ?? null,
    codeTable: (r.codeTable as string | null) ?? null,
    order: Number(r.order),
    sourceColumnId: (r.sourceColumnId as string | null) ?? null,
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
  }
}

export function mapRelationship(r: Row): Relationship | null {
  if (!r) return null
  return {
    id: r.id as string,
    whiteboardId: r.whiteboardId as string,
    sourceTableId: r.sourceTableId as string,
    targetTableId: r.targetTableId as string,
    sourceColumnId: r.sourceColumnId as string,
    targetColumnId: r.targetColumnId as string,
    cardinality: r.cardinality as Cardinality,
    label: (r.label as string | null) ?? null,
    routingPoints: fromDbJson(r.routingPoints),
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
  }
}

export function mapArea(r: Row): Area | null {
  if (!r) return null
  const members = fromDbJson(r.memberTableIds)
  return {
    id: r.id as string,
    whiteboardId: r.whiteboardId as string,
    name: r.name as string,
    color: r.color as string,
    positionX: Number(r.positionX),
    positionY: Number(r.positionY),
    width: Number(r.width),
    height: Number(r.height),
    memberTableIds: Array.isArray(members) ? (members as Array<string>) : [],
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
  }
}

/** Fallback style/props applied when a Shape/Connector row's JSON blob is
 * null or malformed — a row must never be un-renderable because of a bad
 * blob (tech-spec.md §3). */
const DEFAULT_SHAPE_STYLE: ShapeStyle = {
  fill: 'none',
  stroke: 'slate',
  strokeWidth: 2,
  strokeStyle: 'solid',
  fontSize: 16,
  textColor: 'auto',
}

const DEFAULT_CONNECTOR_STYLE: ConnectorStyle = {
  stroke: 'slate',
  strokeWidth: 2,
  strokeStyle: 'solid',
  arrowStart: false,
  arrowEnd: true,
}

function defaultShapeProps(kind: ShapeKind): ShapeProps {
  if (kind === 'line') {
    return {
      kind: 'line',
      x1: 0,
      y1: 0.5,
      x2: 1,
      y2: 0.5,
      arrowStart: false,
      arrowEnd: true,
    }
  }
  return { kind }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function mapShape(r: Row): Shape | null {
  if (!r) return null
  const kind = r.kind as ShapeKind
  const style = fromDbJson(r.style)
  const props = fromDbJson(r.props)
  return {
    id: r.id as string,
    whiteboardId: r.whiteboardId as string,
    kind,
    positionX: Number(r.positionX),
    positionY: Number(r.positionY),
    width: Number(r.width),
    height: Number(r.height),
    rotation: Number(r.rotation),
    zIndex: Number(r.zIndex),
    text: (r.text as string | null) ?? null,
    style: isPlainObject(style)
      ? { ...DEFAULT_SHAPE_STYLE, ...style }
      : DEFAULT_SHAPE_STYLE,
    props: isPlainObject(props)
      ? (props as unknown as ShapeProps)
      : defaultShapeProps(kind),
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
  }
}

export function mapConnector(r: Row): Connector | null {
  if (!r) return null
  const style = fromDbJson(r.style)
  return {
    id: r.id as string,
    whiteboardId: r.whiteboardId as string,
    sourceShapeId: r.sourceShapeId as string,
    targetShapeId: r.targetShapeId as string,
    style: isPlainObject(style)
      ? { ...DEFAULT_CONNECTOR_STYLE, ...style }
      : DEFAULT_CONNECTOR_STYLE,
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
  }
}

export function mapWhiteboardSnapshot(r: Row): WhiteboardSnapshot | null {
  if (!r) return null
  return {
    id: r.id as string,
    whiteboardId: r.whiteboardId as string,
    label: (r.label as string | null) ?? null,
    payload: fromDbJson(r.payload) as unknown as PersistedSnapshotPayload,
    createdByUserId: (r.createdByUserId as string | null) ?? null,
    isAuto: fromDbBool(r.isAuto),
    createdAt: fromDbDate(r.createdAt),
  }
}

export function mapComment(r: Row): Comment | null {
  if (!r) return null
  return {
    id: r.id as string,
    whiteboardId: r.whiteboardId as string,
    parentId: (r.parentId as string | null) ?? null,
    targetType: r.targetType as string,
    targetTableId: (r.targetTableId as string | null) ?? null,
    positionX: r.positionX == null ? null : Number(r.positionX),
    positionY: r.positionY == null ? null : Number(r.positionY),
    authorId: r.authorId as string,
    body: r.body as string,
    resolved: fromDbBool(r.resolved),
    resolvedBy: (r.resolvedBy as string | null) ?? null,
    resolvedAt: r.resolvedAt == null ? null : fromDbDate(r.resolvedAt),
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
  }
}

export function mapCollaborationSession(r: Row): CollaborationSession | null {
  if (!r) return null
  return {
    id: r.id as string,
    whiteboardId: r.whiteboardId as string,
    userId: r.userId as string,
    socketId: r.socketId as string,
    cursor: fromDbJson(r.cursor),
    lastActivityAt: fromDbDate(r.lastActivityAt),
    createdAt: fromDbDate(r.createdAt),
  }
}

// ── Canvas engine mappers ────────────────────────────────────────────────────
// The storage/engine boundary. Rows use positionX/positionY like every other
// table; the engine's own `CanvasElement` uses x/y. These mappers produce the
// RECORD (still positionX/positionY) — the rename to engine space happens once
// more, in src/lib/canvas-element-adapter.ts, and nowhere else.

export function mapCanvasBoard(r: Row): CanvasBoard | null {
  if (!r) return null
  return {
    id: r.id as string,
    name: r.name as string,
    projectId: r.projectId as string,
    folderId: (r.folderId as string | null) ?? null,
    settings: parseCanvasBoardSettings(fromDbJson(r.settings)),
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
  }
}

// ── Issue tracker mappers ────────────────────────────────────────────────────

export function mapIssueBoard(r: Row): IssueBoard | null {
  if (!r) return null
  return {
    id: r.id as string,
    name: r.name as string,
    projectId: r.projectId as string,
    folderId: (r.folderId as string | null) ?? null,
    key: r.key as string,
    nextNumber: Number(r.nextNumber),
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
  }
}

export function mapIssueState(r: Row): IssueStateRecord | null {
  if (!r) return null
  return {
    id: r.id as string,
    boardId: r.boardId as string,
    label: r.label as string,
    color: r.color as string,
    position: Number(r.position),
    isDefault: fromDbBool(r.isDefault),
    isCompleted: fromDbBool(r.isCompleted),
    createdAt: fromDbDate(r.createdAt),
  }
}

export function mapIssueLabel(r: Row): IssueLabelRecord | null {
  if (!r) return null
  return {
    id: r.id as string,
    boardId: r.boardId as string,
    name: r.name as string,
    color: r.color as string,
    createdAt: fromDbDate(r.createdAt),
  }
}

export function mapCanvasElement(r: Row): CanvasElementRecord | null {
  if (!r) return null
  const kind = r.kind as CanvasElementKind
  const style = fromDbJson(r.style)
  const props = fromDbJson(r.props)
  return {
    id: r.id as string,
    boardId: r.boardId as string,
    kind,
    positionX: Number(r.positionX),
    positionY: Number(r.positionY),
    width: Number(r.width),
    height: Number(r.height),
    rotation: Number(r.rotation),
    zIndex: Number(r.zIndex),
    text: (r.text as string | null) ?? null,
    // Merged over the engine's defaults rather than replaced, exactly as
    // mapShape does: a row written before a style field existed must still
    // render, and it renders with the default rather than `undefined`
    // reaching ctx.fillStyle.
    style: isPlainObject(style)
      ? { ...DEFAULT_ELEMENT_STYLE, ...style }
      : DEFAULT_ELEMENT_STYLE,
    props: isPlainObject(props)
      ? (props as unknown as CanvasElementProps)
      : ({ kind } as CanvasElementProps),
    revision: Number(r.revision),
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
  }
}
