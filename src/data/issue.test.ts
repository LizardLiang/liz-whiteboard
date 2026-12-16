// src/data/issue.test.ts
// Data-layer tests for the issue tracker: boards, states, labels, issues.
// Runs against the in-memory SQLite database from src/test/db-helpers.ts.

import { beforeEach, describe, expect, it } from 'vitest'
import { createIssueBoard, deleteIssueBoard } from './issue-board'
import {
  IssueConflictError,
  clearCompletedIssues,
  createIssue,
  deleteIssue,
  findIssueById,
  listIssues,
  moveIssuesToState,
  updateIssue,
} from './issue'
import {
  createIssueState,
  deleteIssueState,
  listIssueStates,
  moveIssueState,
  updateIssueState,
} from './issue-state'
import {
  createIssueLabel,
  deleteIssueLabel,
  listIssueLabels,
} from './issue-label'
import { db } from '@/db'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'

async function setup() {
  const user = makeUser()
  const project = makeProject({ ownerId: user.id })
  const board = await createIssueBoard({ name: 'B', projectId: project.id })
  const states = await listIssueStates(board.id)
  const byLabel = (l: string) => states.find((s) => s.label === l)!
  return { user, project, board, states, byLabel }
}

beforeEach(() => resetDb())

describe('issue board', () => {
  it('seeds six states with one default and one completed', async () => {
    const { states } = await setup()
    expect(states.map((s) => s.label)).toEqual([
      'Backlog',
      'Todo',
      'Processing',
      'Testing',
      'Done',
      'Deprecated',
    ])
    expect(states.filter((s) => s.isDefault).map((s) => s.label)).toEqual([
      'Todo',
    ])
    expect(states.filter((s) => s.isCompleted).map((s) => s.label)).toEqual([
      'Done',
    ])
  })

  it('deleting a board removes its states, labels and issues', async () => {
    const { user, board } = await setup()
    await createIssueLabel({ boardId: board.id, name: 'bug' })
    await createIssue({ boardId: board.id, title: 'x' }, user.id)
    await deleteIssueBoard(board.id)
    for (const t of ['IssueState', 'IssueLabel', 'Issue']) {
      const n = db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get() as {
        n: number
      }
      expect(Number(n.n)).toBe(0)
    }
  })
})

describe('issue numbering', () => {
  it('hands out distinct sequential numbers across 25 back-to-back creates', async () => {
    const { user, board } = await setup()
    const made = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        createIssue({ boardId: board.id, title: `t${i}` }, user.id),
      ),
    )
    const numbers = made.map((i) => i.number).sort((a, b) => a - b)
    expect(numbers).toEqual(Array.from({ length: 25 }, (_, i) => i + 1))
  })

  it('numbers are per board', async () => {
    const { user, project, board } = await setup()
    const other = await createIssueBoard({ name: 'O', projectId: project.id })
    await createIssue({ boardId: board.id, title: 'a' }, user.id)
    const first = await createIssue({ boardId: other.id, title: 'b' }, user.id)
    expect(first.number).toBe(1)
  })

  it('a deleted issue number is not reused', async () => {
    const { user, board } = await setup()
    const a = await createIssue({ boardId: board.id, title: 'a' }, user.id)
    await deleteIssue(a.id)
    const b = await createIssue({ boardId: board.id, title: 'b' }, user.id)
    expect(b.number).toBe(2)
  })
})

describe('issue create and update', () => {
  it('defaults to the Todo state, records the creator, source user', async () => {
    const { user, board } = await setup()
    const i = await createIssue({ boardId: board.id, title: 'a' }, user.id)
    expect(i.state.label).toBe('Todo')
    expect(i.createdById).toBe(user.id)
    expect(i.source).toBe('user')
    expect(i.revision).toBe(0)
    expect(i.completedAt).toBeNull()
  })

  it('rejects a state from another board', async () => {
    const { user, project, board } = await setup()
    const other = await createIssueBoard({ name: 'O', projectId: project.id })
    const foreign = (await listIssueStates(other.id))[0]
    await expect(
      createIssue(
        { boardId: board.id, title: 'a', stateId: foreign.id },
        user.id,
      ),
    ).rejects.toThrow(/not on this issue board/)
  })

  it('rejects a label from another board', async () => {
    const { user, project, board } = await setup()
    const other = await createIssueBoard({ name: 'O', projectId: project.id })
    const label = await createIssueLabel({ boardId: other.id, name: 'x' })
    await expect(
      createIssue(
        { boardId: board.id, title: 'a', labelIds: [label.id] },
        user.id,
      ),
    ).rejects.toThrow(/Label is not on this issue board/)
  })

  it('rejects due before start, on create and across an update', async () => {
    const { user, board } = await setup()
    await expect(
      createIssue(
        {
          boardId: board.id,
          title: 'a',
          startDate: '2026-02-01',
          dueDate: '2026-01-01',
        },
        user.id,
      ),
    ).rejects.toThrow()
    const i = await createIssue(
      { boardId: board.id, title: 'a', startDate: '2026-02-01' },
      user.id,
    )
    await expect(updateIssue(i.id, { dueDate: '2026-01-01' })).rejects.toThrow(
      /before the start date/,
    )
  })

  it('moving into Done stamps completedAt; moving out clears it; update bumps revision', async () => {
    const { user, board, byLabel } = await setup()
    const i = await createIssue({ boardId: board.id, title: 'a' }, user.id)
    const done = (await updateIssue(i.id, { stateId: byLabel('Done').id }))
      .issue
    expect(done.completedAt).not.toBeNull()
    expect(done.revision).toBe(1)
    const back = (await updateIssue(i.id, { stateId: byLabel('Todo').id }))
      .issue
    expect(back.completedAt).toBeNull()
    expect(back.revision).toBe(2)
  })

  it('an update that changes nothing keeps revision and updatedAt', async () => {
    const { user, board, byLabel } = await setup()
    const label = await createIssueLabel({ boardId: board.id, name: 'x' })
    const i = await createIssue(
      { boardId: board.id, title: 'a', priority: 2, labelIds: [label.id] },
      user.id,
    )
    const doneResult = await updateIssue(i.id, { stateId: byLabel('Done').id })
    expect(doneResult.changed).toBe(true)
    const done = doneResult.issue
    const sameResult = await updateIssue(i.id, {
      stateId: byLabel('Done').id,
      title: 'a',
      priority: 2,
      labelIds: [label.id],
      milestone: null,
    })
    const same = sameResult.issue
    expect(sameResult.changed).toBe(false)
    expect(same.revision).toBe(done.revision)
    expect(same.updatedAt).toEqual(done.updatedAt)
    expect(same.completedAt).toEqual(done.completedAt)

    const realResult = await updateIssue(i.id, { title: 'b' })
    const real = realResult.issue
    expect(realResult.changed).toBe(true)
    expect(real.revision).toBe(done.revision + 1)
    const relabelled = await updateIssue(i.id, { labelIds: [] })
    expect(relabelled.changed).toBe(true)
    expect(relabelled.issue.revision).toBe(real.revision + 1)
  })

  it('refuses a stale write and leaves the issue untouched', async () => {
    const { user, board } = await setup()
    const i = await createIssue({ boardId: board.id, title: 'a' }, user.id)
    await updateIssue(i.id, { title: 'b', expectedRevision: 0 })
    await expect(
      updateIssue(i.id, { title: 'c', expectedRevision: 0 }),
    ).rejects.toBeInstanceOf(IssueConflictError)
    expect((await findIssueById(i.id))!.title).toBe('b')
  })

  it('replaces labels as a set', async () => {
    const { user, board } = await setup()
    const a = await createIssueLabel({ boardId: board.id, name: 'a' })
    const b = await createIssueLabel({ boardId: board.id, name: 'b' })
    const i = await createIssue(
      { boardId: board.id, title: 't', labelIds: [a.id] },
      user.id,
    )
    const next = (await updateIssue(i.id, { labelIds: [b.id, b.id] })).issue
    expect(next.labels.map((l) => l.name)).toEqual(['b'])
  })

  it('bulk move sets state, and refuses an issue from another board', async () => {
    const { user, project, board, byLabel } = await setup()
    const other = await createIssueBoard({ name: 'O', projectId: project.id })
    const a = await createIssue({ boardId: board.id, title: 'a' }, user.id)
    const foreign = await createIssue(
      { boardId: other.id, title: 'f' },
      user.id,
    )
    const moved = await moveIssuesToState(
      board.id,
      [a.id],
      byLabel('Testing').id,
    )
    expect(moved.moved[0].state.label).toBe('Testing')
    expect(moved.changedIds).toEqual([a.id])
    const again = await moveIssuesToState(
      board.id,
      [a.id],
      byLabel('Testing').id,
    )
    expect(again.changedIds).toEqual([])
    await expect(
      moveIssuesToState(board.id, [foreign.id], byLabel('Testing').id),
    ).rejects.toThrow(/not on this issue board/)
  })

  it('orders open before done, dated before undated, then newest first', async () => {
    const { user, board, byLabel } = await setup()
    const undated = await createIssue(
      { boardId: board.id, title: 'undated' },
      user.id,
    )
    const dated = await createIssue(
      { boardId: board.id, title: 'dated', dueDate: '2026-03-01' },
      user.id,
    )
    const finished = await createIssue(
      { boardId: board.id, title: 'finished', stateId: byLabel('Done').id },
      user.id,
    )
    const order = (await listIssues(board.id)).map((i) => i.id)
    expect(order).toEqual([dated.id, undated.id, finished.id])
  })

  it('tabs filter active, done and from-ai', async () => {
    const { user, board, byLabel } = await setup()
    await createIssue({ boardId: board.id, title: 'open' }, user.id)
    await createIssue(
      { boardId: board.id, title: 'done', stateId: byLabel('Done').id },
      user.id,
    )
    await createIssue(
      {
        boardId: board.id,
        title: 'robot',
        source: 'ai',
        sourceLabel: 'claude',
      },
      null,
    )
    expect((await listIssues(board.id, { tab: 'active' })).length).toBe(2)
    expect((await listIssues(board.id, { tab: 'done' })).length).toBe(1)
    const ai = await listIssues(board.id, { tab: 'ai' })
    expect(ai.map((i) => i.sourceLabel)).toEqual(['claude'])
  })

  it('clears completed issues only', async () => {
    const { user, board, byLabel } = await setup()
    await createIssue({ boardId: board.id, title: 'open' }, user.id)
    await createIssue(
      { boardId: board.id, title: 'done', stateId: byLabel('Done').id },
      user.id,
    )
    expect(await clearCompletedIssues(board.id)).toBe(1)
    expect((await listIssues(board.id)).length).toBe(1)
  })
})

describe('sub-issues', () => {
  it('rejects self parent, a direct loop and a deep loop', async () => {
    const { user, board } = await setup()
    const a = await createIssue({ boardId: board.id, title: 'a' }, user.id)
    const b = await createIssue(
      { boardId: board.id, title: 'b', parentId: a.id },
      user.id,
    )
    const c = await createIssue(
      { boardId: board.id, title: 'c', parentId: b.id },
      user.id,
    )
    await expect(updateIssue(a.id, { parentId: a.id })).rejects.toThrow(
      /own parent/,
    )
    await expect(updateIssue(a.id, { parentId: b.id })).rejects.toThrow(/loop/)
    await expect(updateIssue(a.id, { parentId: c.id })).rejects.toThrow(/loop/)
  })

  it('rejects a parent from another board', async () => {
    const { user, project, board } = await setup()
    const other = await createIssueBoard({ name: 'O', projectId: project.id })
    const foreign = await createIssue(
      { boardId: other.id, title: 'f' },
      user.id,
    )
    await expect(
      createIssue(
        { boardId: board.id, title: 'a', parentId: foreign.id },
        user.id,
      ),
    ).rejects.toThrow(/Parent issue is not on this issue board/)
  })

  it('computes parent title and child counts; deleting a parent lifts children', async () => {
    const { user, board, byLabel } = await setup()
    const a = await createIssue({ boardId: board.id, title: 'parent' }, user.id)
    const b = await createIssue(
      { boardId: board.id, title: 'kid1', parentId: a.id },
      user.id,
    )
    await createIssue(
      {
        boardId: board.id,
        title: 'kid2',
        parentId: a.id,
        stateId: byLabel('Done').id,
      },
      user.id,
    )
    const parent = (await findIssueById(a.id))!
    expect([parent.childCount, parent.completedChildCount]).toEqual([2, 1])
    expect((await findIssueById(b.id))!.parentTitle).toBe('parent')
    await deleteIssue(a.id)
    const lifted = (await findIssueById(b.id))!
    expect(lifted.parentId).toBeNull()
    expect(lifted.parentTitle).toBeNull()
  })
})

describe('states', () => {
  it('names are unique per board ignoring case', async () => {
    const { board } = await setup()
    await expect(
      createIssueState({ boardId: board.id, label: 'TODO' }),
    ).rejects.toThrow(/already exists/)
  })

  it('default and completed flags move, keeping exactly one of each', async () => {
    const { board, byLabel } = await setup()
    await updateIssueState(byLabel('Testing').id, { isDefault: true })
    await updateIssueState(byLabel('Deprecated').id, { isCompleted: true })
    const states = await listIssueStates(board.id)
    expect(states.filter((s) => s.isDefault).map((s) => s.label)).toEqual([
      'Testing',
    ])
    expect(states.filter((s) => s.isCompleted).map((s) => s.label)).toEqual([
      'Deprecated',
    ])
  })

  it('moving the completed flag re-stamps completedAt on existing issues', async () => {
    const { user, board, byLabel } = await setup()
    const inDone = await createIssue(
      { boardId: board.id, title: 'a', stateId: byLabel('Done').id },
      user.id,
    )
    expect(inDone.completedAt).not.toBeNull()
    await updateIssueState(byLabel('Testing').id, { isCompleted: true })
    expect((await findIssueById(inDone.id))!.completedAt).toBeNull()
  })

  it('cannot delete the default or completed state', async () => {
    const { byLabel } = await setup()
    await expect(deleteIssueState(byLabel('Todo').id)).rejects.toThrow(
      /default/,
    )
    await expect(deleteIssueState(byLabel('Done').id)).rejects.toThrow(
      /completed/,
    )
  })

  it('delete requires a reassignment target when the state holds issues, then moves them', async () => {
    const { user, board, byLabel } = await setup()
    const i = await createIssue(
      { boardId: board.id, title: 'a', stateId: byLabel('Testing').id },
      user.id,
    )
    await expect(deleteIssueState(byLabel('Testing').id)).rejects.toThrow(
      /choose a state/,
    )
    expect(await findIssueById(i.id)).not.toBeNull()
    const res = await deleteIssueState(
      byLabel('Testing').id,
      byLabel('Done').id,
    )
    expect(res.reassigned).toBe(1)
    const moved = (await findIssueById(i.id))!
    expect(moved.state.label).toBe('Done')
    expect(moved.completedAt).not.toBeNull()
  })

  it('refuses a reassignment target from another board', async () => {
    const { user, project, board, byLabel } = await setup()
    const other = await createIssueBoard({ name: 'O', projectId: project.id })
    const foreign = (await listIssueStates(other.id))[0]
    await createIssue(
      { boardId: board.id, title: 'a', stateId: byLabel('Testing').id },
      user.id,
    )
    await expect(
      deleteIssueState(byLabel('Testing').id, foreign.id),
    ).rejects.toThrow(/not a state on this board/)
  })

  it('moves a state up and down and keeps positions dense', async () => {
    const { board, byLabel } = await setup()
    await moveIssueState(byLabel('Testing').id, 'up')
    const after = await listIssueStates(board.id)
    expect(after.map((s) => s.label).slice(2, 4)).toEqual([
      'Testing',
      'Processing',
    ])
    expect(after.map((s) => s.position)).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('rejects a colour outside the palette', async () => {
    const { board } = await setup()
    await expect(
      createIssueState({
        boardId: board.id,
        label: 'X',
        color: '#123456' as never,
      }),
    ).rejects.toThrow()
  })
})

describe('labels', () => {
  it('delete with reassign hands issues to the target without duplicating links', async () => {
    const { user, board } = await setup()
    const a = await createIssueLabel({ boardId: board.id, name: 'a' })
    const b = await createIssueLabel({ boardId: board.id, name: 'b' })
    const both = await createIssue(
      { boardId: board.id, title: 'both', labelIds: [a.id, b.id] },
      user.id,
    )
    const onlyA = await createIssue(
      { boardId: board.id, title: 'onlyA', labelIds: [a.id] },
      user.id,
    )
    const res = await deleteIssueLabel(a.id, b.id)
    expect(res.affected).toBe(2)
    expect((await findIssueById(both.id))!.labels.map((l) => l.name)).toEqual([
      'b',
    ])
    expect((await findIssueById(onlyA.id))!.labels.map((l) => l.name)).toEqual([
      'b',
    ])
    expect((await listIssueLabels(board.id)).map((l) => l.name)).toEqual(['b'])
  })

  it('names are unique per board ignoring case', async () => {
    const { board } = await setup()
    await createIssueLabel({ boardId: board.id, name: 'Bug' })
    await expect(
      createIssueLabel({ boardId: board.id, name: 'bug' }),
    ).rejects.toThrow(/already exists/)
  })
})

describe('schema file safety', () => {
  it('re-running the schema on an existing database is a no-op', async () => {
    const { SCHEMA_SQL } = await import('./schema-sql')
    expect(() => db.exec(SCHEMA_SQL)).not.toThrow()
  })
})
