// src/data/issue-board.ts
// Data access for the IssueBoard entity: the third board kind beside
// Whiteboard and CanvasBoard. Same placement model (projectId + optional
// folderId); a new board is seeded with six workflow states.

import { createIssueBoardSchema, updateIssueBoardSchema } from './schema'
import { seedDefaultIssueStatesSync } from './issue-state'
import type { CreateIssueBoard, UpdateIssueBoard } from './schema'
import type { IssueBoard } from './models'
import { prefillIssueKey } from '@/lib/issue-board/issue-key'
import {
  db,
  genId,
  insert,
  mapIssueBoard,
  nowMs,
  transaction,
  update,
} from '@/db'

function getBoardSync(id: string): IssueBoard | null {
  return mapIssueBoard(
    db.prepare('SELECT * FROM "IssueBoard" WHERE "id" = ?').get(id),
  )
}

/** A folder id that is not in the project reads exactly like a missing folder. */
function assertFolderInProject(
  folderId: string | null | undefined,
  projectId: string,
): void {
  if (folderId === null || folderId === undefined) return
  const folder = db
    .prepare('SELECT "projectId" FROM "Folder" WHERE "id" = ?')
    .get(folderId) as { projectId: string } | undefined
  if (!folder || folder.projectId !== projectId) {
    throw new Error('Folder not found')
  }
}

/** Keys already used by the boards of a project. */
function keysInProject(projectId: string): Array<string> {
  return (
    db
      .prepare('SELECT "key" FROM "IssueBoard" WHERE "projectId" = ?')
      .all(projectId) as Array<{ key: string }>
  ).map((r) => r.key)
}

/** A key is free unless another board of the same project already uses it. */
function assertKeyFree(
  projectId: string,
  key: string,
  exceptBoardId: string | null,
): void {
  const owner = db
    .prepare(
      'SELECT "id", "name" FROM "IssueBoard" WHERE "projectId" = ? AND "key" = ?',
    )
    .get(projectId, key) as { id: string; name: string } | undefined
  if (owner && owner.id !== exceptBoardId) {
    throw new Error(`Key ${key} is already used by board ${owner.name}`)
  }
}

/** Keys in use in a project and the board holding each, for the create dialog. */
export async function listIssueBoardKeys(
  projectId: string,
): Promise<Array<{ key: string; name: string }>> {
  return db
    .prepare(
      'SELECT "key", "name" FROM "IssueBoard" WHERE "projectId" = ? ORDER BY "key"',
    )
    .all(projectId) as Array<{ key: string; name: string }>
}

/**
 * Create an issue board and its six starting states in one transaction.
 * Without a `key` it is prefilled from the name; a key another board of the
 * project holds is refused.
 */
export async function createIssueBoard(
  data: CreateIssueBoard,
): Promise<IssueBoard> {
  const v = createIssueBoardSchema.parse(data)
  return transaction(() => {
    assertFolderInProject(v.folderId, v.projectId)
    let key = v.key
    if (key === undefined) {
      key = prefillIssueKey(v.name, keysInProject(v.projectId))
    } else {
      assertKeyFree(v.projectId, key, null)
    }
    const id = genId()
    const ts = nowMs()
    insert('IssueBoard', {
      id,
      name: v.name,
      projectId: v.projectId,
      folderId: v.folderId ?? null,
      key,
      nextNumber: 1,
      createdAt: ts,
      updatedAt: ts,
    })
    seedDefaultIssueStatesSync(id, ts)
    return getBoardSync(id)!
  })
}

/** Find an issue board by ID. Null when it does not exist. */
export async function findIssueBoardById(
  id: string,
): Promise<IssueBoard | null> {
  return getBoardSync(id)
}

/** All issue boards in a project, most recently updated first. */
export async function findIssueBoardsByProject(
  projectId: string,
): Promise<Array<IssueBoard>> {
  return db
    .prepare(
      'SELECT * FROM "IssueBoard" WHERE "projectId" = ? ORDER BY "updatedAt" DESC',
    )
    .all(projectId)
    .map((r) => mapIssueBoard(r)!)
}

/** Rename or re-file an issue board. Absent folderId leaves it; null moves it to the root. */
export async function updateIssueBoard(
  id: string,
  data: UpdateIssueBoard,
): Promise<IssueBoard> {
  const v = updateIssueBoardSchema.parse(data)
  const board = getBoardSync(id)
  if (!board) throw new Error('Issue board not found')
  assertFolderInProject(v.folderId, board.projectId)
  const values: Record<string, unknown> = { updatedAt: nowMs() }
  if (v.name !== undefined) values.name = v.name
  if (v.key !== undefined && v.key !== board.key) {
    assertKeyFree(board.projectId, v.key, id)
    values.key = v.key
  }
  if (v.folderId !== undefined) values.folderId = v.folderId ?? null
  update('IssueBoard', id, values)
  return getBoardSync(id)!
}

/** Delete an issue board; states, labels, issues and attachment rows cascade. */
export async function deleteIssueBoard(id: string): Promise<IssueBoard> {
  const existing = getBoardSync(id)
  if (!existing) throw new Error('Issue board not found')
  db.prepare('DELETE FROM "IssueBoard" WHERE "id" = ?').run(id)
  return existing
}
