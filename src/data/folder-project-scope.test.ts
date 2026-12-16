// src/data/folder-project-scope.test.ts
// A board filed under a folder of another project (legacy rows from before
// assertFolderInProject) must not show up in that folder's navigator tree, and
// the boot pass must detach it without deleting anything.

import { beforeEach, describe, expect, it } from 'vitest'
import { findAllProjectsWithTreeForUser } from './project'
import { createIssueBoard } from './issue-board'
import { db, detachCrossProjectFolderRefs, genId, nowMs } from '@/db'
import {
  makeCanvasBoard,
  makeProject,
  makeUser,
  makeWhiteboard,
  resetDb,
} from '@/test/db-helpers'

beforeEach(() => resetDb())

function insertFolder(projectId: string, parentFolderId: string | null = null) {
  const id = genId()
  const ts = nowMs()
  db.prepare(
    'INSERT INTO "Folder" ("id","name","projectId","parentFolderId","createdAt","updatedAt") VALUES (?,?,?,?,?,?)',
  ).run(id, 'F', projectId, parentFolderId, ts, ts)
  return id
}

function folderOf(table: string, id: string): string | null {
  return (
    db.prepare(`SELECT "folderId" FROM "${table}" WHERE "id" = ?`).get(id) as {
      folderId: string | null
    }
  ).folderId
}

async function seed() {
  const user = makeUser()
  const a = makeProject({ ownerId: user.id })
  const b = makeProject({ ownerId: user.id })
  const folderB = insertFolder(b.id)
  const folderA = insertFolder(a.id)
  const wb = makeWhiteboard({ projectId: a.id })
  const cb = makeCanvasBoard({ projectId: a.id })
  const ib = await createIssueBoard({ name: 'Issues', projectId: a.id })
  const ownWb = makeWhiteboard({ projectId: b.id })
  // Legacy state: project A's boards sit in project B's folder.
  for (const [table, id] of [
    ['Whiteboard', wb.id],
    ['CanvasBoard', cb.id],
    ['IssueBoard', ib.id],
  ] as const) {
    db.prepare(`UPDATE "${table}" SET "folderId" = ? WHERE "id" = ?`).run(
      folderB,
      id,
    )
  }
  db.prepare('UPDATE "Whiteboard" SET "folderId" = ? WHERE "id" = ?').run(
    folderB,
    ownWb.id,
  )
  const childOfForeign = insertFolder(a.id, folderB)
  return { user, a, b, folderA, folderB, wb, cb, ib, ownWb, childOfForeign }
}

describe('navigator tree is scoped to the project', () => {
  it("does not list project A's boards or folders under project B's folder", async () => {
    const s = await seed()
    const tree = await findAllProjectsWithTreeForUser(s.user.id)
    const projectB = tree.find((p) => p.id === s.b.id)!
    const folder = projectB.folders.find((f) => f.id === s.folderB)!
    expect(folder.whiteboards.map((w) => w.id)).toEqual([s.ownWb.id])
    expect(folder.canvasBoards).toEqual([])
    expect(folder.issueBoards).toEqual([])
    expect(folder.childFolders).toEqual([])
  })
})

describe('detachCrossProjectFolderRefs', () => {
  it('moves foreign-folder rows to the root, keeps every row, and is idempotent', async () => {
    const s = await seed()
    detachCrossProjectFolderRefs(db)
    expect(folderOf('Whiteboard', s.wb.id)).toBeNull()
    expect(folderOf('CanvasBoard', s.cb.id)).toBeNull()
    expect(folderOf('IssueBoard', s.ib.id)).toBeNull()
    // A board in its own project's folder is untouched.
    expect(folderOf('Whiteboard', s.ownWb.id)).toBe(s.folderB)
    const parent = db
      .prepare('SELECT "parentFolderId" FROM "Folder" WHERE "id" = ?')
      .get(s.childOfForeign) as { parentFolderId: string | null }
    expect(parent.parentFolderId).toBeNull()
    const count = (t: string) =>
      (db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get() as { n: number }).n
    const before = [
      count('Whiteboard'),
      count('CanvasBoard'),
      count('IssueBoard'),
      count('Folder'),
    ]
    detachCrossProjectFolderRefs(db)
    expect([
      count('Whiteboard'),
      count('CanvasBoard'),
      count('IssueBoard'),
      count('Folder'),
    ]).toEqual(before)
    expect(folderOf('Whiteboard', s.ownWb.id)).toBe(s.folderB)
  })
})
