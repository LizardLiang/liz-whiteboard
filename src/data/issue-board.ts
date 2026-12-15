// src/data/issue-board.ts
// Data access for the IssueBoard entity: the third board kind beside
// Whiteboard and CanvasBoard. Same placement model (projectId + optional
// folderId); a new board is seeded with six workflow states.

import { createIssueBoardSchema, updateIssueBoardSchema } from './schema'
import { seedDefaultIssueStatesSync } from './issue-state'
import type { CreateIssueBoard, UpdateIssueBoard } from './schema'
import type { IssueBoard } from './models'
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

/** Create an issue board and its six starting states in one transaction. */
export async function createIssueBoard(
  data: CreateIssueBoard,
): Promise<IssueBoard> {
  const v = createIssueBoardSchema.parse(data)
  return transaction(() => {
    assertFolderInProject(v.folderId, v.projectId)
    const id = genId()
    const ts = nowMs()
    insert('IssueBoard', {
      id,
      name: v.name,
      projectId: v.projectId,
      folderId: v.folderId ?? null,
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
