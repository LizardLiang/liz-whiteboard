// The six starting states of a new issue board are named once, at creation, in
// the locale given to createIssueBoard, English without one.

import { beforeEach, describe, expect, it } from 'vitest'
import { createIssueBoard } from './issue-board'
import { listIssueStates } from './issue-state'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'

beforeEach(() => resetDb())

const EN = ['Backlog', 'Todo', 'Processing', 'Testing', 'Done', 'Deprecated']
const ZH_TW = ['待規劃', '待辦', '處理中', '測試中', '已完成', '已棄用']

function project() {
  return makeProject({ ownerId: makeUser().id })
}

async function statesOf(boardId: string) {
  return (await listIssueStates(boardId)).map((s) => ({
    label: s.label,
    isDefault: s.isDefault,
    isCompleted: s.isCompleted,
  }))
}

const expected = (labels: Array<string>) =>
  labels.map((label, i) => ({
    label,
    isDefault: i === 1,
    isCompleted: i === 4,
  }))

describe('default state names of a new issue board', () => {
  it('are Traditional Chinese for a zh-TW creator, with the same default and completed states', async () => {
    const board = await createIssueBoard(
      { name: 'B', projectId: project().id },
      'zh-TW',
    )
    expect(await statesOf(board.id)).toEqual(expected(ZH_TW))
  })

  it('are English when no locale is given', async () => {
    const board = await createIssueBoard({ name: 'B', projectId: project().id })
    expect(await statesOf(board.id)).toEqual(expected(EN))
  })

  it('leave an existing board unchanged when a board is made in another language', async () => {
    const projectId = project().id
    const first = await createIssueBoard({ name: 'A', projectId })
    await createIssueBoard({ name: 'B', projectId }, 'zh-TW')
    expect(await statesOf(first.id)).toEqual(expected(EN))
  })
})
