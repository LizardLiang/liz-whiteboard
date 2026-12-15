// e2e/seed-issue-viewer.ts
// Seeds a project with an issue board and a VIEWER-role member for
// issue-tracker.spec.ts. Run under BUN (needs bun:sqlite):
//   bun run e2e/seed-issue-viewer.ts
// Idempotent: the project is wiped and recreated (cascading to its issue board),
// the viewer user is created only when absent. The ADMIN user is the e2e user
// from e2e/seed.ts, so run that first (global-setup does).
import { createHash } from 'node:crypto'
import { Database } from 'bun:sqlite'
import bcrypt from 'bcryptjs'
import { E2E_VIEWER_USER, IDS } from './fixtures'

const DB_PATH =
  process.env.E2E_DB_PATH ?? new URL('../data/app.db', import.meta.url).pathname

async function hashPassword(password: string): Promise<string> {
  const sha256 = createHash('sha256').update(password).digest('hex')
  return bcrypt.hash(sha256, 12)
}

const db = new Database(DB_PATH)
db.exec('PRAGMA foreign_keys = ON')
db.exec('PRAGMA busy_timeout = 5000')
const now = Date.now()

if (!db.query('SELECT id FROM "User" WHERE id = ?').get(IDS.viewerUser)) {
  db.query(
    'INSERT INTO "User" (id, username, email, passwordHash, createdAt, updatedAt) VALUES (?,?,?,?,?,?)',
  ).run(
    IDS.viewerUser,
    E2E_VIEWER_USER.username,
    E2E_VIEWER_USER.email,
    await hashPassword(E2E_VIEWER_USER.password),
    now,
    now,
  )
}

db.query('DELETE FROM "Project" WHERE id = ?').run(IDS.issueViewerProject)
db.query(
  'INSERT INTO "Project" (id, name, description, createdAt, updatedAt, ownerId) VALUES (?,?,?,?,?,?)',
).run(
  IDS.issueViewerProject,
  'E2E Issue Viewer Project',
  'issue-tracker viewer e2e',
  now,
  now,
  IDS.user,
)
db.query(
  'INSERT INTO "ProjectMember" (id, projectId, userId, role, createdAt, updatedAt) VALUES (?,?,?,?,?,?)',
).run(crypto.randomUUID(), IDS.issueViewerProject, IDS.user, 'ADMIN', now, now)
db.query(
  'INSERT INTO "ProjectMember" (id, projectId, userId, role, createdAt, updatedAt) VALUES (?,?,?,?,?,?)',
).run(
  crypto.randomUUID(),
  IDS.issueViewerProject,
  IDS.viewerUser,
  'VIEWER',
  now,
  now,
)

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
  IDS.issueViewerBoard,
  'E2E Viewer Issues',
  IDS.issueViewerProject,
  null,
  'VWR',
  2,
  now,
  now,
)
db.query(
  'INSERT INTO "IssueState" (id, boardId, label, color, position, isDefault, isCompleted, createdAt) VALUES (?,?,?,?,?,?,?,?)',
).run(
  IDS.issueViewerState,
  IDS.issueViewerBoard,
  'Todo',
  '#7aa2f7',
  0,
  1,
  0,
  now,
)
db.query(
  'INSERT INTO "Issue" (id, boardId, number, title, notes, stateId, priority, source, createdById, createdAt, updatedAt, revision) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
).run(
  IDS.issueViewerIssue,
  IDS.issueViewerBoard,
  1,
  'Viewer can read this',
  '',
  IDS.issueViewerState,
  0,
  'user',
  IDS.user,
  now,
  now,
  0,
)

console.log(`[e2e seed-issue-viewer] ok — board ${IDS.issueViewerBoard}`)
