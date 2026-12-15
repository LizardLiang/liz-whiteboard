// src/lib/issue-board/list-model.test.ts
// Grouping, filtering, selection and drag rules of the issue list view.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ancestorIds,
  descendantIds,
  droppedStateId,
  filterIssues,
  groupIssuesByState,
  isOverdue,
  isRealIsoDate,
  isoPlusDays,
  issuesToMove,
  linkableChildren,
  linkableParents,
  loadCollapsed,
  loadView,
  moveCursor,
  msUntilNextLocalMidnight,
  nextSelection,
  pruneSelection,
  saveCollapsed,
  saveView,
  stateDropId,
  visibleIssueIds,
} from './list-model'
import { formatIssueAgentPrompt } from './clipboard'
import type { IssueRecord, IssueStateRecord } from '@/data/models'

function state(
  id: string,
  position: number,
  isCompleted = false,
): IssueStateRecord {
  return {
    id,
    boardId: 'b',
    label: id,
    color: '#7aa2f7',
    position,
    isDefault: false,
    isCompleted,
    createdAt: new Date(0),
  }
}

function issue(
  id: string,
  s: IssueStateRecord,
  extra: Partial<IssueRecord> = {},
): IssueRecord {
  return {
    id,
    boardId: 'b',
    number: 1,
    title: id,
    notes: '',
    state: s,
    priority: 0,
    milestone: null,
    startDate: null,
    dueDate: null,
    source: 'user',
    sourceLabel: null,
    parentId: null,
    parentNumber: null,
    parentTitle: null,
    childCount: 0,
    completedChildCount: 0,
    labels: [],
    createdById: null,
    createdByName: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    completedAt: null,
    revision: 0,
    ...extra,
  }
}

const todo = state('todo', 1)
const backlog = state('backlog', 0)
const done = state('done', 2, true)

describe('grouping', () => {
  it('lists every state in position order, empty ones included, keeping server order inside', () => {
    const a = issue('a', todo)
    const b = issue('b', todo)
    const c = issue('c', done)
    const groups = groupIssuesByState([a, b, c], [done, todo, backlog])
    expect(groups.map((g) => g.state.id)).toEqual(['backlog', 'todo', 'done'])
    expect(groups[0].items).toEqual([])
    expect(groups[1].items.map((i) => i.id)).toEqual(['a', 'b'])
  })

  it('skips collapsed groups when listing visible rows', () => {
    const groups = groupIssuesByState(
      [issue('a', todo), issue('c', done)],
      [backlog, todo, done],
    )
    expect(visibleIssueIds(groups, new Set())).toEqual(['a', 'c'])
    expect(visibleIssueIds(groups, new Set(['todo']))).toEqual(['c'])
  })
})

describe('tab and label filters', () => {
  const label = {
    id: 'l1',
    boardId: 'b',
    name: 'bug',
    color: '#f7768e',
    createdAt: new Date(0),
  }
  const issues = [
    issue('a', todo, { labels: [label] }),
    issue('b', done, { source: 'ai' }),
  ]

  it('Active hides completed, Done shows only completed, From AI only agent issues', () => {
    expect(
      filterIssues(issues, { tab: 'active', labelId: null }).map((i) => i.id),
    ).toEqual(['a'])
    expect(
      filterIssues(issues, { tab: 'done', labelId: null }).map((i) => i.id),
    ).toEqual(['b'])
    expect(
      filterIssues(issues, { tab: 'ai', labelId: null }).map((i) => i.id),
    ).toEqual(['b'])
    expect(filterIssues(issues, { tab: 'all', labelId: null })).toHaveLength(2)
  })

  it('label filter keeps only issues carrying that label', () => {
    expect(
      filterIssues(issues, { tab: 'all', labelId: 'l1' }).map((i) => i.id),
    ).toEqual(['a'])
  })
})

describe('keyboard cursor', () => {
  const ids = ['a', 'b', 'c']
  it('starts at the top going down and the bottom going up', () => {
    expect(moveCursor(ids, null, 1)).toBe('a')
    expect(moveCursor(ids, null, -1)).toBe('c')
  })
  it('stops at both ends and tolerates an empty list or a vanished row', () => {
    expect(moveCursor(ids, 'c', 1)).toBe('c')
    expect(moveCursor(ids, 'a', -1)).toBe('a')
    expect(moveCursor([], 'a', 1)).toBeNull()
    expect(moveCursor(ids, 'gone', 1)).toBe('a')
  })
})

describe('selection', () => {
  const visible = ['a', 'b', 'c', 'd']
  it('toggles one row on a plain click', () => {
    const one = nextSelection(new Set(), visible, null, 'b', false)
    expect([...one]).toEqual(['b'])
    expect(nextSelection(one, visible, 'b', 'b', false).size).toBe(0)
  })
  it('adds the whole range on shift-click, in either direction', () => {
    expect(
      [...nextSelection(new Set(['b']), visible, 'b', 'd', true)].sort(),
    ).toEqual(['b', 'c', 'd'])
    expect(
      [...nextSelection(new Set(['d']), visible, 'd', 'b', true)].sort(),
    ).toEqual(['b', 'c', 'd'])
  })
  it('falls back to a toggle when the anchor is not visible', () => {
    expect([...nextSelection(new Set(), visible, 'zzz', 'c', true)]).toEqual([
      'c',
    ])
  })
  it('prunes ids of deleted issues', () => {
    const pruned = pruneSelection(new Set(['a', 'gone']), [issue('a', todo)])
    expect([...pruned]).toEqual(['a'])
  })
})

describe('drag and drop', () => {
  it('round-trips a state droppable id and rejects anything else', () => {
    expect(droppedStateId({ id: stateDropId('todo') })).toBe('todo')
    expect(droppedStateId({ id: 'some-issue-id' })).toBeNull()
    expect(droppedStateId(null)).toBeNull()
  })
  it('moves only issues that are not already in the target', () => {
    const issues = [issue('a', todo), issue('b', done)]
    expect(issuesToMove(['a', 'b', 'gone'], issues, 'done')).toEqual(['a'])
  })
})

describe('collapsed memory', () => {
  beforeEach(() => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    })
  })
  afterEach(() => vi.unstubAllGlobals())
  it('is kept per board', () => {
    saveCollapsed('b1', new Set(['s1']))
    expect([...loadCollapsed('b1')]).toEqual(['s1'])
    expect(loadCollapsed('b2').size).toBe(0)
  })
  it('reads corrupt storage as nothing collapsed', () => {
    localStorage.setItem('issue-board.collapsed.b1', '{oops')
    expect(loadCollapsed('b1').size).toBe(0)
  })
})

describe('view memory', () => {
  beforeEach(() => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    })
  })
  afterEach(() => vi.unstubAllGlobals())
  it('Toggle persists: a board switched to kanban opens in kanban, others stay on the list', () => {
    expect(loadView('b1')).toBe('list')
    saveView('b1', 'board')
    expect(loadView('b1')).toBe('board')
    expect(loadView('b2')).toBe('list')
    saveView('b1', 'list')
    expect(loadView('b1')).toBe('list')
  })
  it('reads an unknown stored value as the list', () => {
    localStorage.setItem('issue-board.view.b1', 'kanban?')
    expect(loadView('b1')).toBe('list')
  })
  it('groups issues into one column per state, empty ones included', () => {
    const issues = [issue('a', done)]
    const groups = groupIssuesByState(issues, [done, todo])
    expect(groups.map((g) => g.items.length)).toEqual(
      groups.map((g) => (g.state.id === done.id ? 1 : 0)),
    )
    expect(groups).toHaveLength(2)
  })
})

describe('dates', () => {
  it('validates real calendar days only', () => {
    expect(isRealIsoDate('2026-02-28')).toBe(true)
    expect(isRealIsoDate('2026-02-30')).toBe(false)
    expect(isRealIsoDate('26-2-3')).toBe(false)
  })
  it('adds local days without a UTC shift', () => {
    expect(isoPlusDays(1, new Date(2026, 11, 31))).toBe('2027-01-01')
  })
  it('flags overdue only for open issues', () => {
    expect(
      isOverdue({ dueDate: '2026-01-01', state: todo }, '2026-06-01'),
    ).toBe(true)
    expect(
      isOverdue({ dueDate: '2026-01-01', state: done }, '2026-06-01'),
    ).toBe(false)
    expect(isOverdue({ dueDate: null, state: todo }, '2026-06-01')).toBe(false)
  })
  it('counts the milliseconds to the next local midnight', () => {
    expect(msUntilNextLocalMidnight(new Date(2026, 11, 15, 23, 59, 0))).toBe(
      60_000,
    )
    expect(msUntilNextLocalMidnight(new Date(2026, 11, 31, 0, 0, 0))).toBe(
      24 * 3_600_000,
    )
  })
})

describe('clipboard', () => {
  it('formats an agent prompt with code, uuid, parent, children and the lookup hint', () => {
    const prompt = formatIssueAgentPrompt(
      { id: 'uuid-7', code: 'SIP-07', title: 'Fix\nit', notes: '```js\nopen' },
      'board-1',
      { code: 'SIP-02', title: 'Epic' },
      [{ code: 'SIP-08', title: 'Sub', stateLabel: 'Done', isCompleted: true }],
    )
    expect(prompt).toContain('# Fix it')
    expect(prompt).toContain('```js\nopen\n```')
    expect(prompt).toContain('## Parent\nSIP-02 Epic')
    expect(prompt).toContain('- [x] SIP-08 Sub (Done)')
    expect(prompt).toContain('`issue_list`')
    expect(prompt).toContain('board-1')
    expect(prompt).toContain('issue SIP-07 (uuid-7)')
    expect(prompt).toContain('issueId: uuid-7')
  })
})

describe('sub-issue linking', () => {
  // a -> b -> c, and d on its own.
  const tree = [
    { id: 'a', parentId: null },
    { id: 'b', parentId: 'a' },
    { id: 'c', parentId: 'b' },
    { id: 'd', parentId: null },
  ]
  it('walks descendants and ancestors', () => {
    expect([...descendantIds(tree, 'a')].sort()).toEqual(['b', 'c'])
    expect([...ancestorIds(tree, 'c')].sort()).toEqual(['a', 'b'])
  })
  it('never offers a child that would close a loop', () => {
    expect(linkableChildren(tree, 'b').map((i) => i.id)).toEqual(['d'])
  })
  it('never offers a parent that sits below the issue', () => {
    expect(linkableParents(tree, 'a').map((i) => i.id)).toEqual(['d'])
  })
})
