// src/data/whiteboard.test.ts
// An ER whiteboard can only be filed under a folder of its own project.

import { beforeEach, describe, expect, it } from 'vitest'
import { createWhiteboard, updateWhiteboard } from './whiteboard'
import { db } from '@/db'
import {
  makeProject,
  makeUser,
  makeWhiteboard,
  resetDb,
} from '@/test/db-helpers'

function insertFolder(projectId: string, name: string): string {
  const id = crypto.randomUUID()
  const now = Date.now()
  db.prepare(
    'INSERT INTO "Folder" ("id","name","projectId","parentFolderId","createdAt","updatedAt") VALUES (?,?,?,?,?,?)',
  ).run(id, name, projectId, null, now, now)
  return id
}

function folderOf(id: string): string | null {
  const row = db
    .prepare('SELECT "folderId" FROM "Whiteboard" WHERE "id" = ?')
    .get(id) as { folderId: string | null }
  return row.folderId
}

beforeEach(() => resetDb())

describe('whiteboard folder placement', () => {
  it('refuses to create a whiteboard in a folder of another project', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const other = makeProject({ ownerId: user.id })
    const foreignFolder = insertFolder(other.id, 'Other')

    await expect(
      createWhiteboard({
        name: 'B',
        projectId: mine.id,
        folderId: foreignFolder,
      }),
    ).rejects.toThrow('Folder not found')
    const count = db
      .prepare('SELECT COUNT(*) AS n FROM "Whiteboard" WHERE "projectId" = ?')
      .get(mine.id) as { n: number }
    expect(count.n).toBe(0)
  })

  it('creates a whiteboard in a folder of the same project', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const folder = insertFolder(mine.id, 'Mine')

    const board = await createWhiteboard({
      name: 'B',
      projectId: mine.id,
      folderId: folder,
    })
    expect(board.folderId).toBe(folder)
  })

  it('refuses to move a whiteboard into a folder of another project', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const other = makeProject({ ownerId: user.id })
    const foreignFolder = insertFolder(other.id, 'Other')
    const board = makeWhiteboard({ projectId: mine.id })

    await expect(
      updateWhiteboard(board.id, { folderId: foreignFolder }),
    ).rejects.toThrow('Folder not found')
    expect(folderOf(board.id)).toBeNull()
  })

  it('refuses a project move that would leave the board in its old folder', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const other = makeProject({ ownerId: user.id })
    const folder = insertFolder(mine.id, 'Mine')
    const board = makeWhiteboard({ projectId: mine.id })
    await updateWhiteboard(board.id, { folderId: folder })

    await expect(
      updateWhiteboard(board.id, { projectId: other.id }),
    ).rejects.toThrow('Folder not found')
    expect(folderOf(board.id)).toBe(folder)
  })

  it('moves a whiteboard into a folder of its own project', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const folder = insertFolder(mine.id, 'Mine')
    const board = makeWhiteboard({ projectId: mine.id })

    await updateWhiteboard(board.id, { folderId: folder })
    expect(folderOf(board.id)).toBe(folder)
  })
})
