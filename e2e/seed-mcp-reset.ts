// e2e/seed-mcp-reset.ts
// Users for e2e/password-reset-ends-mcp.spec.ts. Run under Bun. SEED is the
// JSON the spec builds: fresh ids every run, so nothing is wiped.
import './busy-report'
import { createHash, randomUUID } from 'node:crypto'
import { Database } from 'bun:sqlite'
import bcrypt from 'bcryptjs'

const { users, resetTokenHash } = JSON.parse(process.env.SEED as string) as {
  users: Array<{
    id: string
    name: string
    email: string
    password: string
    projectId: string
    whiteboardId: string
  }>
  resetTokenHash: string
}

const db = new Database(process.env.E2E_DB_PATH as string)
db.exec('PRAGMA foreign_keys = ON')
db.exec('PRAGMA busy_timeout = 30000')
const now = Date.now()

for (const user of users) {
  const passwordHash = await bcrypt.hash(
    createHash('sha256').update(user.password).digest('hex'),
    12,
  )
  db.query(
    'INSERT INTO "User" (id, username, email, passwordHash, createdAt, updatedAt) VALUES (?,?,?,?,?,?)',
  ).run(user.id, user.name, user.email, passwordHash, now, now)
  db.query(
    'INSERT INTO "Project" (id, name, description, createdAt, updatedAt, ownerId) VALUES (?,?,?,?,?,?)',
  ).run(user.projectId, `${user.name} project`, null, now, now, user.id)
  db.query(
    'INSERT INTO "ProjectMember" (id, projectId, userId, role, createdAt, updatedAt) VALUES (?,?,?,?,?,?)',
  ).run(randomUUID(), user.projectId, user.id, 'ADMIN', now, now)
  db.query(
    'INSERT INTO "Whiteboard" (id, name, projectId, folderId, canvasState, textSource, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?)',
  ).run(user.whiteboardId, 'ERD', user.projectId, null, null, null, now, now)
}

db.query(
  'INSERT INTO "PasswordResetToken" (id, userId, tokenHash, expiresAt, usedAt, createdAt) VALUES (?,?,?,?,?,?)',
).run(randomUUID(), users[0].id, resetTokenHash, now + 1_800_000, null, now)

console.log('[e2e seed] ok — mcp reset users')
