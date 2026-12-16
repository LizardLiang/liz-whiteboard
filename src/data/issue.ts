// src/data/issue.ts
// Data access for Issue: the rows of an issue board.
//
// Rules kept here so every caller (server functions, the MCP route, tests)
// gets them for free:
//   - `number` is allocated from IssueBoard.nextNumber in the same transaction as
//     the insert, so a failed insert does not burn a number (the driver is
//     synchronous, so calls in one process run one after another);
//   - every id a write names (state, labels, parent) must belong to the
//     same board as the issue;
//   - a parent chain can never loop back on itself;
//   - moving into the completed state stamps completedAt, moving out clears it;
//   - every update bumps `revision`; an update carrying `expectedRevision`
//     is refused with IssueConflictError when the stored revision moved on.

import { claimStagedAttachmentsSync } from './issue-attachment'
import { createIssueSchema, updateIssueSchema } from './schema'
import type { CreateIssue, UpdateIssue } from './schema'
import type { IssueLabelRecord, IssueRecord, IssueSource } from './models'
import { parseIssueCode } from '@/lib/issue-board/issue-key'
import {
  db,
  fromDbDate,
  genId,
  insert,
  mapIssueLabel,
  mapIssueState,
  nowMs,
  transaction,
  update,
} from '@/db'

/** The stored revision no longer matches the one the caller edited from. */
export class IssueConflictError extends Error {
  constructor(public readonly currentRevision: number) {
    super('Issue was changed by someone else; reload and retry')
    this.name = 'IssueConflictError'
  }
}

type Row = Record<string, unknown>

const ISSUE_SELECT = `
  SELECT i.*,
    s."id" AS "s_id", s."boardId" AS "s_boardId", s."label" AS "s_label",
    s."color" AS "s_color", s."position" AS "s_position",
    s."isDefault" AS "s_isDefault", s."isCompleted" AS "s_isCompleted",
    s."createdAt" AS "s_createdAt",
    p."number" AS "parentNumber", p."title" AS "parentTitle",
    u."username" AS "createdByName",
    (SELECT COUNT(*) FROM "Issue" c WHERE c."parentId" = i."id") AS "childCount",
    (SELECT COUNT(*) FROM "Issue" c
       INNER JOIN "IssueState" cs ON cs."id" = c."stateId"
       WHERE c."parentId" = i."id" AND cs."isCompleted" = 1) AS "completedChildCount"
  FROM "Issue" i
  INNER JOIN "IssueState" s ON s."id" = i."stateId"
  LEFT JOIN "Issue" p ON p."id" = i."parentId"
  LEFT JOIN "User" u ON u."id" = i."createdById"`

// LizMeter order: open before done, dated before undated, soonest first, newest first.
const ISSUE_ORDER = `
  ORDER BY s."isCompleted" ASC, (i."dueDate" IS NULL) ASC, i."dueDate" ASC,
           i."createdAt" DESC, i."number" DESC`

function labelsFor(
  issueIds: Array<string>,
): Map<string, Array<IssueLabelRecord>> {
  const out = new Map<string, Array<IssueLabelRecord>>()
  if (issueIds.length === 0) return out
  const marks = issueIds.map(() => '?').join(',')
  const rows = db
    .prepare(
      `SELECT l.*, k."issueId" AS "k_issueId" FROM "IssueLabelLink" k
       INNER JOIN "IssueLabel" l ON l."id" = k."labelId"
       WHERE k."issueId" IN (${marks})
       ORDER BY l."name" COLLATE NOCASE ASC`,
    )
    .all(...issueIds)
  for (const r of rows) {
    const list = out.get(r.k_issueId as string) ?? []
    list.push(mapIssueLabel(r)!)
    out.set(r.k_issueId as string, list)
  }
  return out
}

function hydrate(rows: Array<Row>): Array<IssueRecord> {
  const labels = labelsFor(rows.map((r) => r.id as string))
  return rows.map((r) => ({
    id: r.id as string,
    boardId: r.boardId as string,
    number: Number(r.number),
    title: r.title as string,
    notes: (r.notes as string | null) ?? '',
    state: mapIssueState({
      id: r.s_id,
      boardId: r.s_boardId,
      label: r.s_label,
      color: r.s_color,
      position: r.s_position,
      isDefault: r.s_isDefault,
      isCompleted: r.s_isCompleted,
      createdAt: r.s_createdAt,
    })!,
    priority: Number(r.priority),
    milestone: (r.milestone as string | null) ?? null,
    startDate: (r.startDate as string | null) ?? null,
    dueDate: (r.dueDate as string | null) ?? null,
    source: r.source as IssueSource,
    sourceLabel: (r.sourceLabel as string | null) ?? null,
    parentId: (r.parentId as string | null) ?? null,
    parentNumber: r.parentNumber == null ? null : Number(r.parentNumber),
    parentTitle: (r.parentTitle as string | null) ?? null,
    childCount: Number(r.childCount),
    completedChildCount: Number(r.completedChildCount),
    labels: labels.get(r.id as string) ?? [],
    createdById: (r.createdById as string | null) ?? null,
    createdByName: (r.createdByName as string | null) ?? null,
    createdAt: fromDbDate(r.createdAt),
    updatedAt: fromDbDate(r.updatedAt),
    completedAt: r.completedAt == null ? null : fromDbDate(r.completedAt),
    revision: Number(r.revision),
  }))
}

function getIssueSync(id: string): IssueRecord | null {
  const row = db.prepare(`${ISSUE_SELECT} WHERE i."id" = ?`).get(id)
  return row ? hydrate([row])[0] : null
}

function stateRow(
  stateId: string,
): { boardId: string; isCompleted: number } | undefined {
  return db
    .prepare('SELECT "boardId", "isCompleted" FROM "IssueState" WHERE "id" = ?')
    .get(stateId) as { boardId: string; isCompleted: number } | undefined
}

function assertLabelsOnBoard(boardId: string, labelIds: Array<string>): void {
  for (const labelId of new Set(labelIds)) {
    const row = db
      .prepare('SELECT "boardId" FROM "IssueLabel" WHERE "id" = ?')
      .get(labelId) as { boardId: string } | undefined
    if (!row || row.boardId !== boardId)
      throw new Error('Label is not on this issue board')
  }
}

function assertParentValid(
  boardId: string,
  parentId: string,
  issueId: string | null,
): void {
  if (parentId === issueId) throw new Error('An issue cannot be its own parent')
  const parent = db
    .prepare('SELECT "boardId" FROM "Issue" WHERE "id" = ?')
    .get(parentId) as { boardId: string } | undefined
  if (!parent || parent.boardId !== boardId)
    throw new Error('Parent issue is not on this issue board')
  if (issueId === null) return
  // Walk up from the proposed parent; meeting the issue itself means a loop.
  const seen = new Set<string>()
  let cursor: string | null = parentId
  while (cursor && !seen.has(cursor)) {
    if (cursor === issueId)
      throw new Error('That parent would make the sub-issues loop')
    seen.add(cursor)
    const next = db
      .prepare('SELECT "parentId" FROM "Issue" WHERE "id" = ?')
      .get(cursor) as { parentId: string | null } | undefined
    cursor = next?.parentId ?? null
  }
}

function replaceLabels(issueId: string, labelIds: Array<string>): void {
  db.prepare('DELETE FROM "IssueLabelLink" WHERE "issueId" = ?').run(issueId)
  for (const labelId of new Set(labelIds)) {
    db.prepare(
      'INSERT INTO "IssueLabelLink" ("issueId","labelId") VALUES (?,?)',
    ).run(issueId, labelId)
  }
}

export interface ListIssuesFilter {
  tab?: 'all' | 'active' | 'done' | 'ai'
  labelId?: string
  stateId?: string
  parentId?: string
  limit?: number
  offset?: number
}

/** Issues of a board in LizMeter order, optionally filtered. */
export async function listIssues(
  boardId: string,
  filter: ListIssuesFilter = {},
): Promise<Array<IssueRecord>> {
  const where = ['i."boardId" = ?']
  const params: Array<string | number> = [boardId]
  if (filter.tab === 'active') where.push('s."isCompleted" = 0')
  if (filter.tab === 'done') where.push('s."isCompleted" = 1')
  if (filter.tab === 'ai') where.push(`i."source" = 'ai'`)
  if (filter.labelId) {
    where.push(
      'EXISTS (SELECT 1 FROM "IssueLabelLink" k WHERE k."issueId" = i."id" AND k."labelId" = ?)',
    )
    params.push(filter.labelId)
  }
  if (filter.stateId) {
    where.push('i."stateId" = ?')
    params.push(filter.stateId)
  }
  if (filter.parentId) {
    where.push('i."parentId" = ?')
    params.push(filter.parentId)
  }
  let sql = `${ISSUE_SELECT} WHERE ${where.join(' AND ')} ${ISSUE_ORDER}`
  if (filter.limit !== undefined) {
    sql += ' LIMIT ? OFFSET ?'
    params.push(
      Math.max(0, Math.floor(filter.limit)),
      Math.max(0, Math.floor(filter.offset ?? 0)),
    )
  }
  return hydrate(db.prepare(sql).all(...params))
}

export async function findIssueById(id: string): Promise<IssueRecord | null> {
  return getIssueSync(id)
}

/** Find an issue by its board-scoped number (the number inside its code). */
export async function findIssueByNumber(
  boardId: string,
  number: number,
): Promise<IssueRecord | null> {
  const row = db
    .prepare(`${ISSUE_SELECT} WHERE i."boardId" = ? AND i."number" = ?`)
    .get(boardId, number)
  return row ? hydrate([row])[0] : null
}

/** Find an issue by its code (`SIP-01`, case and padding ignored) within a project. */
export async function findIssueByCode(
  projectId: string,
  code: string,
): Promise<IssueRecord | null> {
  const parsed = parseIssueCode(code)
  if (!parsed) return null
  const board = db
    .prepare(
      'SELECT "id" FROM "IssueBoard" WHERE "projectId" = ? AND "key" = ?',
    )
    .get(projectId, parsed.key) as { id: string } | undefined
  if (!board) return null
  return findIssueByNumber(board.id, parsed.number)
}

export async function createIssue(
  data: CreateIssue,
  createdById: string | null,
): Promise<IssueRecord> {
  const v = createIssueSchema.parse(data)
  return transaction(() => {
    const board = db
      .prepare('SELECT "nextNumber" FROM "IssueBoard" WHERE "id" = ?')
      .get(v.boardId) as { nextNumber: number } | undefined
    if (!board) throw new Error('Issue board not found')

    let stateId = v.stateId
    if (stateId === undefined) {
      const def = db
        .prepare(
          'SELECT "id" FROM "IssueState" WHERE "boardId" = ? AND "isDefault" = 1',
        )
        .get(v.boardId) as { id: string } | undefined
      if (!def) throw new Error('Issue board has no default state')
      stateId = def.id
    }
    const st = stateRow(stateId)
    if (!st || st.boardId !== v.boardId)
      throw new Error('State is not on this issue board')
    if (v.labelIds) assertLabelsOnBoard(v.boardId, v.labelIds)
    if (v.parentId) assertParentValid(v.boardId, v.parentId, null)

    const number = Number(board.nextNumber)
    db.prepare(
      'UPDATE "IssueBoard" SET "nextNumber" = ?, "updatedAt" = ? WHERE "id" = ?',
    ).run(number + 1, nowMs(), v.boardId)

    const id = genId()
    const ts = nowMs()
    insert('Issue', {
      id,
      boardId: v.boardId,
      number,
      title: v.title,
      notes: v.notes ?? '',
      stateId,
      priority: v.priority ?? 0,
      milestone: v.milestone || null,
      startDate: v.startDate ?? null,
      dueDate: v.dueDate ?? null,
      source: v.source ?? 'user',
      sourceLabel: v.sourceLabel ?? null,
      parentId: v.parentId ?? null,
      createdById,
      createdAt: ts,
      updatedAt: ts,
      completedAt: st.isCompleted ? ts : null,
      revision: 0,
    })
    if (v.labelIds) replaceLabels(id, v.labelIds)
    const notes = v.notes ?? ''
    const claimedNotes = claimStagedAttachmentsSync(
      v.boardId,
      id,
      notes,
      createdById,
    )
    if (claimedNotes !== notes) update('Issue', id, { notes: claimedNotes })
    return getIssueSync(id)!
  })
}

/** An update's result: the stored issue, and whether the call wrote anything. */
export interface IssueUpdateResult {
  issue: IssueRecord
  changed: boolean
}

function updateSync(id: string, v: UpdateIssue): IssueUpdateResult {
  const prior = db.prepare('SELECT * FROM "Issue" WHERE "id" = ?').get(id)
  if (!prior) throw new Error('Issue not found')
  const boardId = prior.boardId as string
  const revision = Number(prior.revision)
  if (v.expectedRevision !== undefined && v.expectedRevision !== revision)
    throw new IssueConflictError(revision)

  // Only fields that differ from the stored row are written; a call that changes
  // nothing leaves updatedAt and revision alone, so no client refetches for it.
  const values: Record<string, unknown> = {}
  const set = (key: string, next: unknown) => {
    if (next !== prior[key]) values[key] = next
  }
  if (v.title !== undefined) set('title', v.title)
  if (v.notes !== undefined) set('notes', v.notes)
  if (v.priority !== undefined) set('priority', v.priority)
  if (v.milestone !== undefined) set('milestone', v.milestone || null)
  if (v.startDate !== undefined) set('startDate', v.startDate)
  if (v.dueDate !== undefined) set('dueDate', v.dueDate)

  // The due >= start rule has to hold for the stored result, not only for
  // the fields this call happens to name.
  const start = (v.startDate !== undefined ? v.startDate : prior.startDate) as
    | string
    | null
  const due = (v.dueDate !== undefined ? v.dueDate : prior.dueDate) as
    | string
    | null
  if (start && due && due < start)
    throw new Error('Due date cannot be before the start date')

  if (v.stateId !== undefined && v.stateId !== prior.stateId) {
    const st = stateRow(v.stateId)
    if (!st || st.boardId !== boardId)
      throw new Error('State is not on this issue board')
    values.stateId = v.stateId
    values.completedAt = st.isCompleted ? nowMs() : null
  }
  if (v.parentId !== undefined) {
    if (v.parentId) assertParentValid(boardId, v.parentId, id)
    set('parentId', v.parentId)
  }
  let labelsChanged = false
  if (v.labelIds !== undefined) {
    assertLabelsOnBoard(boardId, v.labelIds)
    const current = new Set(
      db
        .prepare('SELECT "labelId" FROM "IssueLabelLink" WHERE "issueId" = ?')
        .all(id)
        .map((r) => r.labelId as string),
    )
    const wanted = new Set(v.labelIds)
    labelsChanged =
      current.size !== wanted.size || [...wanted].some((l) => !current.has(l))
    if (labelsChanged) replaceLabels(id, v.labelIds)
  }
  if (Object.keys(values).length === 0 && !labelsChanged) {
    return { issue: getIssueSync(id)!, changed: false }
  }
  values.updatedAt = nowMs()
  values.revision = revision + 1
  update('Issue', id, values)
  return { issue: getIssueSync(id)!, changed: true }
}
export async function updateIssue(
  id: string,
  data: UpdateIssue,
): Promise<IssueUpdateResult> {
  const v = updateIssueSchema.parse(data)
  return transaction(() => updateSync(id, v))
}

/**
 * Move many issues of one board to a state (bulk "Move to…", drag of a
 * selection). `changedIds` names the issues that were not already there.
 */
export async function moveIssuesToState(
  boardId: string,
  issueIds: Array<string>,
  stateId: string,
): Promise<{ moved: Array<IssueRecord>; changedIds: Array<string> }> {
  return transaction(() => {
    const st = stateRow(stateId)
    if (!st || st.boardId !== boardId)
      throw new Error('State is not on this issue board')
    const moved: Array<IssueRecord> = []
    const changedIds: Array<string> = []
    for (const issueId of new Set(issueIds)) {
      const row = db
        .prepare('SELECT "boardId" FROM "Issue" WHERE "id" = ?')
        .get(issueId) as { boardId: string } | undefined
      if (!row || row.boardId !== boardId)
        throw new Error('Issue is not on this issue board')
      const result = updateSync(issueId, { stateId })
      moved.push(result.issue)
      if (result.changed) changedIds.push(issueId)
    }
    return { moved, changedIds }
  })
}

/** Delete an issue. Its sub-issues become top-level issues. */
export async function deleteIssue(id: string): Promise<IssueRecord> {
  return transaction(() => {
    const existing = getIssueSync(id)
    if (!existing) throw new Error('Issue not found')
    db.prepare('DELETE FROM "Issue" WHERE "id" = ?').run(id)
    return existing
  })
}

/** Delete many issues of one board. Returns how many were removed. */
export async function deleteIssues(
  boardId: string,
  issueIds: Array<string>,
): Promise<number> {
  return transaction(() => {
    let n = 0
    for (const issueId of new Set(issueIds)) {
      const hit = db
        .prepare('SELECT 1 AS x FROM "Issue" WHERE "id" = ? AND "boardId" = ?')
        .get(issueId, boardId)
      if (!hit) continue
      db.prepare('DELETE FROM "Issue" WHERE "id" = ?').run(issueId)
      n += 1
    }
    return n
  })
}

/** "Clear N done": delete every issue in the board's completed state. */
export async function clearCompletedIssues(boardId: string): Promise<number> {
  return transaction(() => {
    const where = `"boardId" = ? AND "stateId" IN
      (SELECT "id" FROM "IssueState" WHERE "boardId" = ? AND "isCompleted" = 1)`
    const n = db
      .prepare(`SELECT COUNT(*) AS n FROM "Issue" WHERE ${where}`)
      .get(boardId, boardId) as { n: number }
    db.prepare(`DELETE FROM "Issue" WHERE ${where}`).run(boardId, boardId)
    return Number(n.n)
  })
}
