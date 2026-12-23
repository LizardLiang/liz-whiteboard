// src/lib/issue-board/server-functions.test.ts
// A board is named in the creator's language. createServerFn cannot run outside
// a request, so it is reduced to its handler; the role check and the data layer
// are real.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createIssueBoardFn } from './server-functions'
import { createIssueBoard } from '@/data/issue-board'
import { listIssueStates } from '@/data/issue-state'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'

const signedIn = vi.hoisted(() => ({ id: '' }))

vi.mock('@tanstack/react-start', () => ({
  createServerFn: () => {
    const builder = {
      validator: () => builder,
      handler: (handler: unknown) => handler,
    }
    return builder
  },
}))
vi.mock('@/lib/auth/middleware', () => ({
  requireAuth:
    (handler: (ctx: unknown, data: unknown) => unknown) => (data: unknown) =>
      handler({ user: signedIn }, data),
}))
vi.mock('@/lib/i18n/server-locale', () => ({
  getRequestLocale: () => Promise.resolve('zh-TW'),
}))

beforeEach(() => resetDb())

const columns = async (boardId: string) =>
  (await listIssueStates(boardId)).map((state) => state.label)

describe('createIssueBoardFn', () => {
  it("names the columns in the creator's language", async () => {
    signedIn.id = makeUser().id
    const project = makeProject({ ownerId: signedIn.id })
    const chinese = await createIssueBoard(
      { name: 'zh', projectId: project.id },
      'zh-TW',
    )
    const create = createIssueBoardFn as unknown as (data: {
      name: string
      projectId: string
    }) => Promise<{ id: string }>

    const board = await create({ name: 'B', projectId: project.id })

    const expected = await columns(chinese.id)
    expect(expected).toContain('待辦')
    expect(await columns(board.id)).toEqual(expected)
  })
})
