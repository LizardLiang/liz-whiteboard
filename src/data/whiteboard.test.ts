// src/data/whiteboard.test.ts
// An ER whiteboard can only be filed under a folder of its own project.

import { beforeEach, describe, expect, it } from 'vitest'
import { createWhiteboard, updateWhiteboard } from './whiteboard'
import { updateWhiteboardSchema } from './schema'
import type { UpdateWhiteboard } from './schema'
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

  it('refuses to move a whiteboard into another project', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const other = makeProject({ ownerId: user.id })
    const board = makeWhiteboard({ projectId: mine.id })

    const move = { projectId: other.id } as unknown as UpdateWhiteboard
    await expect(updateWhiteboard(board.id, move)).rejects.toThrow()
    expect(() => updateWhiteboardSchema.parse(move)).toThrow()
    const row = db
      .prepare('SELECT "projectId" FROM "Whiteboard" WHERE "id" = ?')
      .get(board.id) as { projectId: string }
    expect(row.projectId).toBe(mine.id)
  })

  it('still renames a whiteboard', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const board = makeWhiteboard({ projectId: mine.id })

    const updated = await updateWhiteboard(board.id, { name: 'Renamed' })
    expect(updated.name).toBe('Renamed')
    expect(updated.projectId).toBe(mine.id)
  })

  it('moves a whiteboard into a folder of its own project', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const folder = insertFolder(mine.id, 'Mine')
    const board = makeWhiteboard({ projectId: mine.id })

    await updateWhiteboard(board.id, { folderId: folder })
    expect(folderOf(board.id)).toBe(folder)
  })

  it('moves a whiteboard back to the root with folderId null', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const folder = insertFolder(mine.id, 'Mine')
    const board = makeWhiteboard({ projectId: mine.id })
    await updateWhiteboard(board.id, { folderId: folder })

    await updateWhiteboard(board.id, { folderId: null })
    expect(folderOf(board.id)).toBeNull()
  })

  it('creates a root whiteboard when folderId is null', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })

    const board = await createWhiteboard({
      name: 'B',
      projectId: mine.id,
      folderId: null,
    })
    expect(board.folderId).toBeNull()
  })
})
