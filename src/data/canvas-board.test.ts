// src/data/canvas-board.test.ts
// A canvas board can only be filed under a folder of its own project.

import { beforeEach, describe, expect, it } from 'vitest'
import { createCanvasBoard, updateCanvasBoard } from './canvas-board'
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

describe('canvas board folder placement', () => {
  it('refuses to create a board in a folder of another project', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const other = makeProject({ ownerId: user.id })
    const foreignFolder = insertFolder(other.id, 'Other')

    await expect(
      createCanvasBoard({
        name: 'B',
        projectId: mine.id,
        folderId: foreignFolder,
      }),
    ).rejects.toThrow('Folder not found')
    const count = db
      .prepare('SELECT COUNT(*) AS n FROM "CanvasBoard" WHERE "projectId" = ?')
      .get(mine.id) as { n: number }
    expect(count.n).toBe(0)
  })

  it('refuses to move a board into a folder of another project', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const other = makeProject({ ownerId: user.id })
    const foreignFolder = insertFolder(other.id, 'Other')
    const board = await createCanvasBoard({ name: 'B', projectId: mine.id })

    await expect(
      updateCanvasBoard(board.id, { folderId: foreignFolder }),
    ).rejects.toThrow('Folder not found')
    const row = db
      .prepare('SELECT "folderId" FROM "CanvasBoard" WHERE "id" = ?')
      .get(board.id) as { folderId: string | null }
    expect(row.folderId).toBeNull()
  })

  it('files a board under a folder of its own project', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const folder = insertFolder(mine.id, 'Mine')

    const board = await createCanvasBoard({
      name: 'B',
      projectId: mine.id,
      folderId: folder,
    })
    expect(board.folderId).toBe(folder)
    const moved = await updateCanvasBoard(board.id, { folderId: null })
    expect(moved.folderId).toBeNull()
  })
})
