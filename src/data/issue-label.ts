// src/data/issue-label.ts
// Data access for IssueLabel: per-board tags attached to issues many-to-many.

import {
  ISSUE_COLORS,
  createIssueLabelSchema,
  updateIssueLabelSchema,
} from './schema'
import type { CreateIssueLabel, UpdateIssueLabel } from './schema'
import type { IssueLabelRecord } from './models'
import {
  db,
  genId,
  insert,
  mapIssueLabel,
  nowMs,
  transaction,
  update,
} from '@/db'

/** A board with more labels than this is refused another, so a page load stays bounded. */
export const MAX_LABELS_PER_BOARD = 200

function getLabelSync(id: string): IssueLabelRecord | null {
  return mapIssueLabel(
    db.prepare('SELECT * FROM "IssueLabel" WHERE "id" = ?').get(id),
  )
}

function assertNameFree(
  boardId: string,
  name: string,
  exceptId: string | null,
): void {
  const clash = db
    .prepare(
      'SELECT "id" FROM "IssueLabel" WHERE "boardId" = ? AND "name" = ? COLLATE NOCASE',
    )
    .get(boardId, name) as { id: string } | undefined
  if (clash && clash.id !== exceptId) {
    throw new Error(`A label named "${name}" already exists on this board`)
  }
}

export async function listIssueLabels(
  boardId: string,
): Promise<Array<IssueLabelRecord>> {
  return db
    .prepare(
      'SELECT * FROM "IssueLabel" WHERE "boardId" = ? ORDER BY "name" COLLATE NOCASE ASC',
    )
    .all(boardId)
    .map((r) => mapIssueLabel(r)!)
}

export async function findIssueLabelById(
  id: string,
): Promise<IssueLabelRecord | null> {
  return getLabelSync(id)
}

export async function createIssueLabel(
  data: CreateIssueLabel,
): Promise<IssueLabelRecord> {
  const v = createIssueLabelSchema.parse(data)
  return transaction(() => {
    assertNameFree(v.boardId, v.name, null)
    const count = db
      .prepare('SELECT COUNT(*) AS n FROM "IssueLabel" WHERE "boardId" = ?')
      .get(v.boardId) as { n: number }
    if (Number(count.n) >= MAX_LABELS_PER_BOARD) {
      throw new Error(
        `This board already has ${MAX_LABELS_PER_BOARD} labels. Delete one before adding another.`,
      )
    }
    const id = genId()
    insert('IssueLabel', {
      id,
      boardId: v.boardId,
      name: v.name,
      color: v.color ?? ISSUE_COLORS[0],
      createdAt: nowMs(),
    })
    return getLabelSync(id)!
  })
}

export async function updateIssueLabel(
  id: string,
  data: UpdateIssueLabel,
): Promise<IssueLabelRecord> {
  const v = updateIssueLabelSchema.parse(data)
  return transaction(() => {
    const prior = getLabelSync(id)
    if (!prior) throw new Error('Issue label not found')
    const values: Record<string, unknown> = {}
    if (v.name !== undefined) {
      assertNameFree(prior.boardId, v.name, id)
      values.name = v.name
    }
    if (v.color !== undefined) values.color = v.color
    update('IssueLabel', id, values)
    return getLabelSync(id)!
  })
}

export async function countIssuesWithLabel(id: string): Promise<number> {
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM "IssueLabelLink" WHERE "labelId" = ?')
    .get(id) as { n: number }
  return Number(row.n)
}

/**
 * Delete a label. With `reassignTo`, issues that carried it get that label
 * instead (an issue that already has the target keeps one link). Returns how
 * many issues carried the deleted label.
 */
export async function deleteIssueLabel(
  id: string,
  reassignTo?: string,
): Promise<{ affected: number }> {
  return transaction(() => {
    const label = getLabelSync(id)
    if (!label) throw new Error('Issue label not found')
    const affected = Number(
      (
        db
          .prepare(
            'SELECT COUNT(*) AS n FROM "IssueLabelLink" WHERE "labelId" = ?',
          )
          .get(id) as { n: number }
      ).n,
    )
    if (reassignTo) {
      if (reassignTo === id)
        throw new Error('Cannot reassign issues to the label being deleted')
      const target = getLabelSync(reassignTo)
      if (!target || target.boardId !== label.boardId)
        throw new Error('Reassignment target is not a label on this board')
      db.prepare(
        `INSERT OR IGNORE INTO "IssueLabelLink" ("issueId","labelId")
         SELECT "issueId", ? FROM "IssueLabelLink" WHERE "labelId" = ?`,
      ).run(reassignTo, id)
    }
    db.prepare(
      `UPDATE "Issue" SET "revision" = "revision" + 1, "updatedAt" = ?
       WHERE "id" IN (SELECT "issueId" FROM "IssueLabelLink" WHERE "labelId" = ?)`,
    ).run(nowMs(), id)
    db.prepare('DELETE FROM "IssueLabel" WHERE "id" = ?').run(id)
    return { affected }
  })
}
