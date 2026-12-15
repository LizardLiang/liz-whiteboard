// src/data/folder.test.ts
// A folder can only be nested under a parent folder of its own project.

import { beforeEach, describe, expect, it } from 'vitest'
import { createFolder } from './folder'
import { db } from '@/db'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'

function folderCount(projectId: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM "Folder" WHERE "projectId" = ?')
    .get(projectId) as { n: number }
  return row.n
}

beforeEach(() => resetDb())

describe('folder parent placement', () => {
  it('refuses a parent folder that belongs to another project', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const other = makeProject({ ownerId: user.id })
    const foreignParent = await createFolder({
      name: 'Other',
      projectId: other.id,
    })

    await expect(
      createFolder({
        name: 'Child',
        projectId: mine.id,
        parentFolderId: foreignParent.id,
      }),
    ).rejects.toThrow('Folder not found')
    expect(folderCount(mine.id)).toBe(0)
  })

  it('refuses a parent folder that does not exist', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })

    await expect(
      createFolder({
        name: 'Child',
        projectId: mine.id,
        parentFolderId: crypto.randomUUID(),
      }),
    ).rejects.toThrow('Folder not found')
  })

  it('nests a folder under a parent of the same project', async () => {
    const user = makeUser()
    const mine = makeProject({ ownerId: user.id })
    const parent = await createFolder({ name: 'Parent', projectId: mine.id })

    const child = await createFolder({
      name: 'Child',
      projectId: mine.id,
      parentFolderId: parent.id,
    })
    expect(child.parentFolderId).toBe(parent.id)
  })
})
