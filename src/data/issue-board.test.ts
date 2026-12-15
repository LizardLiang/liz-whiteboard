// src/data/issue-board.test.ts
// A board can only be filed under a folder of its own project.

import { beforeEach, describe, expect, it } from 'vitest'
import { createIssueBoard, updateIssueBoard } from './issue-board'
import { db } from '@/db'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'

function insertFolder(projectId: string, name: string): string {
  const id = crypto.randomUUID()
  const now = Date.now()
  db.prepare(
    'INSERT INTO "Folder" ("id","name","projectId","parentFolderId","createdAt","updatedAt") VALUES (?,?,?,?,?,?)',
  ).run(id, name, projectId, null, now, now)
  return id
}

beforeEach(() => resetDb())

describe('issue board folder placement', () => {
  it('refuses to move a board into a folder of another project', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const other = makeProject({ ownerId: user.id })
    const foreignFolder = insertFolder(other.id, 'Other')
    const board = await createIssueBoard({ name: 'B', projectId: mine.id })

    await expect(
      updateIssueBoard(board.id, { folderId: foreignFolder }),
    ).rejects.toThrow('Folder not found')
    const row = db
      .prepare('SELECT "folderId" FROM "IssueBoard" WHERE "id" = ?')
      .get(board.id) as { folderId: string | null }
    expect(row.folderId).toBeNull()
  })

  it('refuses to create a board in a folder of another project', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const other = makeProject({ ownerId: user.id })
    const foreignFolder = insertFolder(other.id, 'Other')

    await expect(
      createIssueBoard({
        name: 'B',
        projectId: mine.id,
        folderId: foreignFolder,
      }),
    ).rejects.toThrow('Folder not found')
    const count = db
      .prepare('SELECT COUNT(*) AS n FROM "IssueBoard" WHERE "projectId" = ?')
      .get(mine.id) as { n: number }
    expect(count.n).toBe(0)
  })

  it('accepts a folder of the same project and the root', async () => {
    const user = makeUser()
    const project = makeProject({ ownerId: user.id })
    const folderId = insertFolder(project.id, 'F')
    const board = await createIssueBoard({
      name: 'B',
      projectId: project.id,
      folderId,
    })
    expect(board.folderId).toBe(folderId)
    const moved = await updateIssueBoard(board.id, { folderId: null })
    expect(moved.folderId).toBeNull()
  })
})
