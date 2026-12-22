// src/data/resolve-project.ts
// Shared helpers to resolve projectId from child resources.
// Used by server function files for permission checks.

import { db } from '@/db'

/**
 * Resolve projectId for a whiteboard by ID.
 * Returns null if the whiteboard does not exist.
 */
export async function getWhiteboardProjectId(
  whiteboardId: string,
): Promise<string | null> {
  const wb = db
    .prepare('SELECT "projectId" FROM "Whiteboard" WHERE "id" = ?')
    .get(whiteboardId)
  return (wb?.projectId as string | undefined) ?? null
}

/**
 * Resolve projectId for a folder by ID.
 * Returns null if the folder does not exist.
 */
export async function getFolderProjectId(
  folderId: string,
): Promise<string | null> {
  const folder = db
    .prepare('SELECT "projectId" FROM "Folder" WHERE "id" = ?')
    .get(folderId)
  return (folder?.projectId as string | undefined) ?? null
}

/**
 * Resolve projectId for a table by table ID (via its whiteboard).
 * Returns null if the table does not exist.
 */
export async function getTableProjectId(
  tableId: string,
): Promise<string | null> {
  const row = db
    .prepare(
      `SELECT w."projectId" AS "projectId"
       FROM "DiagramTable" t
       INNER JOIN "Whiteboard" w ON w."id" = t."whiteboardId"
       WHERE t."id" = ?`,
    )
    .get(tableId)
  return (row?.projectId as string | undefined) ?? null
}

/**
 * Resolve projectId for a column by column ID (via its table's whiteboard).
 * Returns null if the column does not exist.
 */
export async function getColumnProjectId(
  columnId: string,
): Promise<string | null> {
  const row = db
    .prepare(
      `SELECT w."projectId" AS "projectId"
       FROM "Column" c
       INNER JOIN "DiagramTable" t ON t."id" = c."tableId"
       INNER JOIN "Whiteboard" w ON w."id" = t."whiteboardId"
       WHERE c."id" = ?`,
    )
    .get(columnId)
  return (row?.projectId as string | undefined) ?? null
}

/**
 * Resolve projectId for a relationship by relationship ID (via its whiteboard).
 * Returns null if the relationship does not exist.
 */
export async function getRelationshipProjectId(
  relationshipId: string,
): Promise<string | null> {
  const row = db
    .prepare(
      `SELECT w."projectId" AS "projectId"
       FROM "Relationship" r
       INNER JOIN "Whiteboard" w ON w."id" = r."whiteboardId"
       WHERE r."id" = ?`,
    )
    .get(relationshipId)
  return (row?.projectId as string | undefined) ?? null
}

/**
 * Resolve projectId for a comment by comment ID (via its whiteboard, GH #110).
 * Returns null if the comment does not exist.
 */
export async function getCommentProjectId(
  commentId: string,
): Promise<string | null> {
  const row = db
    .prepare(
      `SELECT w."projectId" AS "projectId"
       FROM "Comment" c
       INNER JOIN "Whiteboard" w ON w."id" = c."whiteboardId"
       WHERE c."id" = ?`,
    )
    .get(commentId)
  return (row?.projectId as string | undefined) ?? null
}

/**
 * Resolve projectId for a canvas board by ID (FigJam-style canvas engine,
 * milestone 1). Returns null if the board does not exist.
 *
 * A canvas board is a separate board kind from `Whiteboard` and carries its
 * own `projectId`, so this is a direct lookup rather than a join — but it
 * feeds the SAME `requireServerFnRole` guard, which is the point: canvas
 * boards inherit project permissions unchanged rather than inventing a
 * second authorisation model.
 */
export async function getCanvasBoardProjectId(
  boardId: string,
): Promise<string | null> {
  const row = db
    .prepare('SELECT "projectId" FROM "CanvasBoard" WHERE "id" = ?')
    .get(boardId)
  return (row?.projectId as string | undefined) ?? null
}

/** Resolve projectId for an issue board. Null when the board does not exist. */
export async function getIssueBoardProjectId(
  boardId: string,
): Promise<string | null> {
  const row = db
    .prepare('SELECT "projectId" FROM "IssueBoard" WHERE "id" = ?')
    .get(boardId)
  return (row?.projectId as string | undefined) ?? null
}

/** Resolve projectId for an issue (via its board). Null when it does not exist. */
export async function getIssueProjectId(
  issueId: string,
): Promise<string | null> {
  const row = db
    .prepare(
      `SELECT b."projectId" AS "projectId"
       FROM "Issue" i
       INNER JOIN "IssueBoard" b ON b."id" = i."boardId"
       WHERE i."id" = ?`,
    )
    .get(issueId)
  return (row?.projectId as string | undefined) ?? null
}

/** Resolve projectId for an issue state (via its board). */
export async function getIssueStateProjectId(
  stateId: string,
): Promise<string | null> {
  const row = db
    .prepare(
      `SELECT b."projectId" AS "projectId"
       FROM "IssueState" s
       INNER JOIN "IssueBoard" b ON b."id" = s."boardId"
       WHERE s."id" = ?`,
    )
    .get(stateId)
  return (row?.projectId as string | undefined) ?? null
}

/** Resolve projectId for an issue label (via its board). */
export async function getIssueLabelProjectId(
  labelId: string,
): Promise<string | null> {
  const row = db
    .prepare(
      `SELECT b."projectId" AS "projectId"
       FROM "IssueLabel" l
       INNER JOIN "IssueBoard" b ON b."id" = l."boardId"
       WHERE l."id" = ?`,
    )
    .get(labelId)
  return (row?.projectId as string | undefined) ?? null
}

/** Resolve projectId for an issue attachment (via its board). */
export async function getIssueAttachmentProjectId(
  attachmentId: string,
): Promise<string | null> {
  const row = db
    .prepare(
      `SELECT b."projectId" AS "projectId"
       FROM "IssueAttachment" a
       INNER JOIN "IssueBoard" b ON b."id" = a."boardId"
       WHERE a."id" = ?`,
    )
    .get(attachmentId)
  return (row?.projectId as string | undefined) ?? null
}

/**
 * Resolve the whiteboard a table belongs to.
 * Returns null if the table does not exist.
 */
export async function getTableWhiteboardId(
  tableId: string,
): Promise<string | null> {
  const row = db
    .prepare('SELECT "whiteboardId" FROM "DiagramTable" WHERE "id" = ?')
    .get(tableId)
  return (row?.whiteboardId as string | undefined) ?? null
}

/**
 * Resolve the whiteboard a column belongs to (via its table).
 * Returns null if the column does not exist.
 */
export async function getColumnWhiteboardId(
  columnId: string,
): Promise<string | null> {
  const row = db
    .prepare(
      `SELECT t."whiteboardId" AS "whiteboardId"
       FROM "Column" c
       INNER JOIN "DiagramTable" t ON t."id" = c."tableId"
       WHERE c."id" = ?`,
    )
    .get(columnId)
  return (row?.whiteboardId as string | undefined) ?? null
}
