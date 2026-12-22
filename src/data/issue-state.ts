// src/data/issue-state.ts
// Data access for IssueState: the per-board workflow columns of an issue board.
//
// Invariants kept here, never left to callers:
//   - a board always has exactly one default state and exactly one completed state;
//   - the default and the completed state cannot be deleted;
//   - a state with issues is deleted only after those issues are moved to a
//     target state on the same board.
//
// Functions marked "Sync" run inside the caller's transaction; the exported
// async functions open their own.

import {
  ISSUE_COLORS,
  createIssueStateSchema,
  updateIssueStateSchema,
} from './schema'
import type { CreateIssueState, UpdateIssueState } from './schema'
import type { IssueStateRecord } from './models'
import type { Locale } from '@/lib/i18n/resolve-locale'
import {
  db,
  genId,
  insert,
  mapIssueState,
  nowMs,
  toDbBool,
  transaction,
  update,
} from '@/db'
import { translate } from '@/lib/i18n/translate'

const DEFAULT_STATES: ReadonlyArray<{
  name: 'backlog' | 'todo' | 'processing' | 'testing' | 'done' | 'deprecated'
  color: string
  isDefault?: boolean
  isCompleted?: boolean
}> = [
  { name: 'backlog', color: '#565f89' },
  { name: 'todo', color: '#7aa2f7', isDefault: true },
  { name: 'processing', color: '#e0af68' },
  { name: 'testing', color: '#bb9af7' },
  { name: 'done', color: '#9ece6a', isCompleted: true },
  { name: 'deprecated', color: '#f7768e' },
]

/**
 * Seed the six starting states of a new board, named in `locale` and stored as
 * ordinary editable labels. Runs inside the caller's transaction.
 */
export function seedDefaultIssueStatesSync(
  boardId: string,
  ts: number,
  locale: Locale,
): void {
  DEFAULT_STATES.forEach((s, position) => {
    insert('IssueState', {
      id: genId(),
      boardId,
      label: translate(locale, `issues.defaultStates.${s.name}`),
      color: s.color,
      position,
      isDefault: toDbBool(s.isDefault ?? false),
      isCompleted: toDbBool(s.isCompleted ?? false),
      createdAt: ts,
    })
  })
}

function getStateSync(id: string): IssueStateRecord | null {
  return mapIssueState(
    db.prepare('SELECT * FROM "IssueState" WHERE "id" = ?').get(id),
  )
}

function listStatesSync(boardId: string): Array<IssueStateRecord> {
  return db
    .prepare(
      'SELECT * FROM "IssueState" WHERE "boardId" = ? ORDER BY "position" ASC, "createdAt" ASC',
    )
    .all(boardId)
    .map((r) => mapIssueState(r)!)
}

function assertLabelFree(
  boardId: string,
  label: string,
  exceptId: string | null,
): void {
  const clash = db
    .prepare(
      'SELECT "id" FROM "IssueState" WHERE "boardId" = ? AND "label" = ? COLLATE NOCASE',
    )
    .get(boardId, label) as { id: string } | undefined
  if (clash && clash.id !== exceptId) {
    throw new Error(`A state named "${label}" already exists on this board`)
  }
}

/** Reset completedAt on issues whose state's completed flag changed. */
function resyncCompletedAt(boardId: string, ts: number): void {
  db.prepare(
    `UPDATE "Issue" SET "completedAt" = ?, "revision" = "revision" + 1
     WHERE "boardId" = ? AND "completedAt" IS NULL
       AND "stateId" IN (SELECT "id" FROM "IssueState" WHERE "boardId" = ? AND "isCompleted" = 1)`,
  ).run(ts, boardId, boardId)
  db.prepare(
    `UPDATE "Issue" SET "completedAt" = NULL, "revision" = "revision" + 1
     WHERE "boardId" = ? AND "completedAt" IS NOT NULL
       AND "stateId" IN (SELECT "id" FROM "IssueState" WHERE "boardId" = ? AND "isCompleted" = 0)`,
  ).run(boardId, boardId)
}

export async function listIssueStates(
  boardId: string,
): Promise<Array<IssueStateRecord>> {
  return listStatesSync(boardId)
}

export async function findIssueStateById(
  id: string,
): Promise<IssueStateRecord | null> {
  return getStateSync(id)
}

/** A board with more states than this is refused another, so a page load stays bounded. */
export const MAX_STATES_PER_BOARD = 200

export async function createIssueState(
  data: CreateIssueState,
): Promise<IssueStateRecord> {
  const v = createIssueStateSchema.parse(data)
  return transaction(() => {
    assertLabelFree(v.boardId, v.label, null)
    const count = db
      .prepare('SELECT COUNT(*) AS n FROM "IssueState" WHERE "boardId" = ?')
      .get(v.boardId) as { n: number }
    if (Number(count.n) >= MAX_STATES_PER_BOARD) {
      throw new Error(
        `This board already has ${MAX_STATES_PER_BOARD} states. Delete one before adding another.`,
      )
    }
    const top = db
      .prepare(
        'SELECT COALESCE(MAX("position"), -1) AS p FROM "IssueState" WHERE "boardId" = ?',
      )
      .get(v.boardId) as { p: number }
    const id = genId()
    insert('IssueState', {
      id,
      boardId: v.boardId,
      label: v.label,
      color: v.color ?? ISSUE_COLORS[0],
      position: Number(top.p) + 1,
      isDefault: 0,
      isCompleted: 0,
      createdAt: nowMs(),
    })
    return getStateSync(id)!
  })
}

export async function updateIssueState(
  id: string,
  data: UpdateIssueState,
): Promise<IssueStateRecord> {
  const v = updateIssueStateSchema.parse(data)
  return transaction(() => {
    const prior = getStateSync(id)
    if (!prior) throw new Error('Issue state not found')

    const values: Record<string, unknown> = {}
    if (v.label !== undefined) {
      assertLabelFree(prior.boardId, v.label, id)
      values.label = v.label
    }
    if (v.color !== undefined) values.color = v.color
    update('IssueState', id, values)

    // The default and completed flags are exclusive per board: setting one
    // moves it from the previous holder. There is no way to clear the flag
    // other than moving it, which keeps "exactly one" true.
    if (v.isDefault) {
      db.prepare(
        'UPDATE "IssueState" SET "isDefault" = 0 WHERE "boardId" = ?',
      ).run(prior.boardId)
      update('IssueState', id, { isDefault: 1 })
    }
    if (v.isCompleted) {
      db.prepare(
        'UPDATE "IssueState" SET "isCompleted" = 0 WHERE "boardId" = ?',
      ).run(prior.boardId)
      update('IssueState', id, { isCompleted: 1 })
      resyncCompletedAt(prior.boardId, nowMs())
    }
    return getStateSync(id)!
  })
}

/** Swap a state with its neighbour; positions are renumbered 0..n-1. */
export async function moveIssueState(
  id: string,
  direction: 'up' | 'down',
): Promise<Array<IssueStateRecord>> {
  return transaction(() => {
    const state = getStateSync(id)
    if (!state) throw new Error('Issue state not found')
    const ordered = listStatesSync(state.boardId)
    const from = ordered.findIndex((s) => s.id === id)
    const to = direction === 'up' ? from - 1 : from + 1
    if (to >= 0 && to < ordered.length) {
      const [moved] = ordered.splice(from, 1)
      ordered.splice(to, 0, moved)
    }
    ordered.forEach((s, i) => update('IssueState', s.id, { position: i }))
    return listStatesSync(state.boardId)
  })
}

export async function countIssuesInState(id: string): Promise<number> {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM "Issue" WHERE "stateId" = ?')
    .get(id) as { n: number }
  return Number(row.n)
}

/**
 * Delete a state. Issues in it move to `reassignTo` first; that is required
 * whenever the state holds any issue. Returns how many issues were moved.
 */
export async function deleteIssueState(
  id: string,
  reassignTo?: string,
): Promise<{ reassigned: number }> {
  return transaction(() => {
    const state = getStateSync(id)
    if (!state) throw new Error('Issue state not found')
    if (state.isDefault) throw new Error('The default state cannot be deleted')
    if (state.isCompleted)
      throw new Error('The completed state cannot be deleted')

    const n = Number(
      (
        db
          .prepare('SELECT COUNT(*) AS n FROM "Issue" WHERE "stateId" = ?')
          .get(id) as { n: number }
      ).n,
    )
    if (n > 0) {
      if (!reassignTo) {
        throw new Error(
          `${n} issue(s) are in this state; choose a state to move them to`,
        )
      }
      if (reassignTo === id)
        throw new Error('Cannot reassign issues to the state being deleted')
      const target = getStateSync(reassignTo)
      if (!target || target.boardId !== state.boardId)
        throw new Error('Reassignment target is not a state on this board')
      db.prepare(
        `UPDATE "Issue" SET "stateId" = ?, "completedAt" = ?, "updatedAt" = ?,
           "revision" = "revision" + 1 WHERE "stateId" = ?`,
      ).run(target.id, target.isCompleted ? nowMs() : null, nowMs(), id)
    }
    db.prepare('DELETE FROM "IssueState" WHERE "id" = ?').run(id)
    // Keep positions dense after the gap.
    listStatesSync(state.boardId).forEach((s, i) =>
      update('IssueState', s.id, { position: i }),
    )
    return { reassigned: n }
  })
}
