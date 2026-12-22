// src/lib/issue-board/list-model.ts
// Pure rules behind the grouped issue list: tab and label filtering, grouping
// by state, keyboard-cursor movement, shift-range selection, drag-drop ids and
// the per-board collapsed-group memory. No React, no DOM except localStorage
// access wrapped in try/catch, so every rule is testable without a browser.

import type { IssueRecord, IssueStateRecord } from '@/data/models'

export type IssueTab = 'all' | 'active' | 'done' | 'ai'

export const ISSUE_TABS: ReadonlyArray<{ id: IssueTab; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'done', label: 'Done' },
  { id: 'ai', label: 'From AI' },
]

export const ISSUE_PRIORITY_LABELS = [
  'No priority',
  'Urgent',
  'High',
  'Medium',
  'Low',
] as const

export function issuePriorityLabel(priority: number): string {
  return ISSUE_PRIORITY_LABELS[priority] ?? ISSUE_PRIORITY_LABELS[0]
}

export interface IssueFilter {
  tab: IssueTab
  /** Label id, or null for any label. */
  labelId: string | null
}

export interface IssueGroup {
  state: IssueStateRecord
  items: Array<IssueRecord>
}

/** Issues passing the tab and label filter, in the order the server sent them. */
export function filterIssues(
  issues: ReadonlyArray<IssueRecord>,
  filter: IssueFilter,
): Array<IssueRecord> {
  return issues.filter((issue) => {
    if (filter.tab === 'active' && issue.state.isCompleted) return false
    if (filter.tab === 'done' && !issue.state.isCompleted) return false
    if (filter.tab === 'ai' && issue.source !== 'ai') return false
    if (
      filter.labelId !== null &&
      !issue.labels.some((l) => l.id === filter.labelId)
    ) {
      return false
    }
    return true
  })
}

/** One group per state in state order, empty states included. */
export function groupIssuesByState(
  issues: ReadonlyArray<IssueRecord>,
  states: ReadonlyArray<IssueStateRecord>,
): Array<IssueGroup> {
  const byState = new Map<string, Array<IssueRecord>>()
  for (const issue of issues) {
    const list = byState.get(issue.state.id)
    if (list) list.push(issue)
    else byState.set(issue.state.id, [issue])
  }
  return [...states]
    .sort((a, b) => a.position - b.position)
    .map((state) => ({ state, items: byState.get(state.id) ?? [] }))
}

/** Row ids in rendered order, skipping collapsed groups. */
export function visibleIssueIds(
  groups: ReadonlyArray<IssueGroup>,
  collapsed: ReadonlySet<string>,
): Array<string> {
  return groups.flatMap((g) =>
    collapsed.has(g.state.id) ? [] : g.items.map((i) => i.id),
  )
}

/**
 * Move the keyboard cursor. With no cursor, down starts at the top and up at
 * the bottom; the cursor never leaves the list.
 */
export function moveCursor(
  ids: ReadonlyArray<string>,
  current: string | null,
  delta: 1 | -1,
): string | null {
  if (ids.length === 0) return null
  const at = current === null ? -1 : ids.indexOf(current)
  if (at === -1) return delta > 0 ? ids[0] : ids[ids.length - 1]
  return ids[Math.min(ids.length - 1, Math.max(0, at + delta))]
}

/**
 * The selection after a checkbox click. A shift-click adds the whole range
 * between the anchor and the clicked row; a plain click toggles one row.
 */
export function nextSelection(
  selected: ReadonlySet<string>,
  visibleIds: ReadonlyArray<string>,
  anchor: string | null,
  clicked: string,
  shiftKey: boolean,
): Set<string> {
  const next = new Set(selected)
  if (shiftKey && anchor !== null) {
    const from = visibleIds.indexOf(anchor)
    const to = visibleIds.indexOf(clicked)
    if (from !== -1 && to !== -1) {
      for (const id of visibleIds.slice(
        Math.min(from, to),
        Math.max(from, to) + 1,
      )) {
        next.add(id)
      }
      return next
    }
  }
  if (next.has(clicked)) next.delete(clicked)
  else next.add(clicked)
  return next
}

/** Drop the ids of issues that no longer exist (deleted elsewhere). */
export function pruneSelection(
  selected: ReadonlySet<string>,
  issues: ReadonlyArray<IssueRecord>,
): ReadonlySet<string> {
  if (selected.size === 0) return selected
  const live = new Set(issues.map((i) => i.id))
  const next = new Set([...selected].filter((id) => live.has(id)))
  return next.size === selected.size ? selected : next
}

const DROP_PREFIX = 'state:'

/** Namespaces state droppables so a state id cannot collide with an issue id. */
export function stateDropId(stateId: string): string {
  return `${DROP_PREFIX}${stateId}`
}

/** The state a drag was released over, or null for anything else. */
export function droppedStateId(
  over: { id: number | string } | null | undefined,
): string | null {
  if (over === null || over === undefined) return null
  const raw = String(over.id)
  return raw.startsWith(DROP_PREFIX) ? raw.slice(DROP_PREFIX.length) : null
}

/**
 * Which of `ids` change state when dropped on `targetStateId`. Rows already
 * there and ids no longer in the list are skipped.
 */
export function issuesToMove(
  ids: ReadonlyArray<string>,
  issues: ReadonlyArray<IssueRecord>,
  targetStateId: string,
): Array<string> {
  const byId = new Map(issues.map((i) => [i.id, i]))
  return ids.filter((id) => {
    const issue = byId.get(id)
    return issue !== undefined && issue.state.id !== targetStateId
  })
}

const COLLAPSED_PREFIX = 'issue-board.collapsed.'

/** Collapsed state ids for one board; unreadable storage reads as none. */
export function loadCollapsed(boardId: string): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_PREFIX + boardId)
    if (raw === null) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((v): v is string => typeof v === 'string'))
  } catch {
    return new Set()
  }
}

export function saveCollapsed(boardId: string, ids: ReadonlySet<string>): void {
  try {
    localStorage.setItem(COLLAPSED_PREFIX + boardId, JSON.stringify([...ids]))
  } catch {
    // Storage unavailable only costs the collapse memory.
  }
}

export type IssueView = 'list' | 'board'

const VIEW_PREFIX = 'issue-board.view.'

/** The remembered view of one board; unreadable or unknown storage reads as the list. */
export function loadView(boardId: string): IssueView {
  try {
    return localStorage.getItem(VIEW_PREFIX + boardId) === 'board'
      ? 'board'
      : 'list'
  } catch {
    return 'list'
  }
}

export function saveView(boardId: string, view: IssueView): void {
  try {
    localStorage.setItem(VIEW_PREFIX + boardId, view)
  } catch {
    // Storage unavailable only costs the view memory.
  }
}

/** YYYY-MM-DD in local time; `toISOString` would shift the day behind UTC. */
export function isoPlusDays(days: number, from: Date = new Date()): string {
  const d = new Date(from)
  d.setDate(d.getDate() + days)
  const month = String(d.getMonth() + 1).padStart(2, '0')
  return `${d.getFullYear()}-${month}-${String(d.getDate()).padStart(2, '0')}`
}

/** Milliseconds from `from` to the next local midnight (when "today" changes). */
export function msUntilNextLocalMidnight(from: Date = new Date()): number {
  const next = new Date(from)
  next.setHours(24, 0, 0, 0)
  return next.getTime() - from.getTime()
}

/** A date-only string at UTC noon, so it cannot slip a day in a negative timezone. */
export function isoDayToDate(iso: string): Date {
  return new Date(`${iso}T12:00:00Z`)
}

/** "Jan 5"-style label for a date-only string, in `locale` (else the browser's). */
export function formatDay(iso: string, locale?: string): string {
  return isoDayToDate(iso).toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
  })
}

/** Well-formed is not enough: 2026-02-30 matches the shape but rolls forward. */
export function isRealIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = isoDayToDate(value)
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  )
}

export function isOverdue(
  issue: Pick<IssueRecord, 'dueDate' | 'state'>,
  today: string,
): boolean {
  return (
    issue.dueDate !== null && !issue.state.isCompleted && issue.dueDate < today
  )
}

type TreeNode = Pick<IssueRecord, 'id' | 'parentId'>

/** Ids of every issue below `rootId` in the parent chain (children, grandchildren, ...). */
export function descendantIds(
  issues: ReadonlyArray<TreeNode>,
  rootId: string,
): Set<string> {
  const out = new Set<string>()
  const queue = [rootId]
  while (queue.length > 0) {
    const current = queue.pop()!
    for (const issue of issues) {
      if (issue.parentId === current && !out.has(issue.id)) {
        out.add(issue.id)
        queue.push(issue.id)
      }
    }
  }
  return out
}

/** Ids from `issueId`'s parent up to the top of its chain. */
export function ancestorIds(
  issues: ReadonlyArray<TreeNode>,
  issueId: string,
): Set<string> {
  const byId = new Map(issues.map((i) => [i.id, i]))
  const out = new Set<string>()
  let parent = byId.get(issueId)?.parentId ?? null
  while (parent !== null && !out.has(parent)) {
    out.add(parent)
    parent = byId.get(parent)?.parentId ?? null
  }
  return out
}

/** Issues that may become sub-issues of `issueId`: not itself, an ancestor, or already a child. */
export function linkableChildren<T extends TreeNode>(
  issues: ReadonlyArray<T>,
  issueId: string,
): Array<T> {
  const ancestors = ancestorIds(issues, issueId)
  return issues.filter(
    (i) => i.id !== issueId && !ancestors.has(i.id) && i.parentId !== issueId,
  )
}

/** Issues that may become the parent of `issueId`: not itself, a descendant, or the current parent. */
export function linkableParents<T extends TreeNode>(
  issues: ReadonlyArray<T>,
  issueId: string,
): Array<T> {
  const below = descendantIds(issues, issueId)
  const current = issues.find((i) => i.id === issueId)?.parentId ?? null
  return issues.filter(
    (i) => i.id !== issueId && !below.has(i.id) && i.id !== current,
  )
}
