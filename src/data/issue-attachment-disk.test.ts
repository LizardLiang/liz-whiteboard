// @vitest-environment node
// S-2: a free-space figure that cannot be read refuses the upload (507)
// instead of skipping the disk floor.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { storeIssueAttachment } from './issue-attachment'
import { createIssueBoard } from './issue-board'
import type * as nodeFs from 'node:fs'
import { listBlobs } from '@/lib/issue-attachments/storage'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'

const state = vi.hoisted(() => ({ statfsBroken: true }))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof nodeFs>()
  const mocked = {
    ...actual,
    statfsSync: (...args: Parameters<typeof actual.statfsSync>) => {
      if (state.statfsBroken) throw new Error('statfs not supported')
      return actual.statfsSync(...args)
    },
  }
  return { ...mocked, default: mocked }
})

const root = mkdtempSync(join(tmpdir(), 'issue-att-disk-'))
process.env.ISSUE_ATTACHMENTS_DIR = join(root, 'attachments')
afterAll(() => rmSync(root, { recursive: true, force: true }))
beforeEach(() => {
  resetDb()
  state.statfsBroken = true
})

async function setup() {
  const user = makeUser()
  const project = makeProject({ ownerId: user.id })
  const board = await createIssueBoard({ name: 'B', projectId: project.id })
  return { user, board }
}

describe('free disk space cannot be read (S-2)', () => {
  it('refuses the upload with 507 and stores nothing', async () => {
    const { user, board } = await setup()
    await expect(
      storeIssueAttachment({
        boardId: board.id,
        issueId: null,
        createdById: user.id,
        fileName: 'a.bin',
        claimedMime: '',
        bytes: new Uint8Array([1, 2, 3]),
      }),
    ).rejects.toMatchObject({ status: 507 })
    expect(listBlobs()).toHaveLength(0)
  })

  it('accepts it when the figure is readable', async () => {
    state.statfsBroken = false
    const { user, board } = await setup()
    const record = await storeIssueAttachment({
      boardId: board.id,
      issueId: null,
      createdById: user.id,
      fileName: 'a.bin',
      claimedMime: '',
      bytes: new Uint8Array([1, 2, 3]),
    })
    expect(record.sizeBytes).toBe(3)
  })
})
