// src/data/issue-attachment.ts
// Data access for IssueAttachment: metadata rows for files whose bytes sit in
// the attachments directory (see src/lib/issue-attachments/storage.ts).
//
// Lifecycle:
//   - upload without an issue  -> staged row (issueId NULL);
//   - issue create             -> staged rows whose URL is in the notes are claimed;
//   - sweep (start-up, hourly) -> staged rows older than 24 h are deleted;
//   - a blob is deleted when no row references its sha256, immediately when a
//     row is removed here, and by the sweep for rows an issue/board delete
//     cascaded away.

import type { IssueAttachmentRecord } from './models'
import { db, fromDbDate, genId, insert, nowMs } from '@/db'
import { classifyAttachment } from '@/lib/issue-attachments/validate'
import {
  listBlobs,
  removeBlob,
  sha256Hex,
  writeBlob,
} from '@/lib/issue-attachments/storage'

/** A staged upload nobody claimed within this long is deleted. */
export const STAGED_TTL_MS = 24 * 60 * 60 * 1000
/** An unreferenced blob younger than this is left alone (an upload may be mid-flight). */
const ORPHAN_GRACE_MS = 60 * 60 * 1000

/** The URL an attachment is reached by; also what the notes embed. */
export function attachmentUrl(id: string): string {
  return `/api/issue-attachments/${id}`
}

const URL_ID = /\/api\/issue-attachments\/([0-9a-f]{8}-[0-9a-f-]{27})/gi

type Row = Record<string, unknown>

function mapAttachment(r: Row): IssueAttachmentRecord {
  return {
    id: r.id as string,
    boardId: r.boardId as string,
    issueId: (r.issueId as string | null) ?? null,
    sha256: r.sha256 as string,
    fileName: r.fileName as string,
    mimeType: r.mimeType as string,
    sizeBytes: Number(r.sizeBytes),
    kind: r.kind as 'image' | 'file',
    createdById: (r.createdById as string | null) ?? null,
    createdAt: fromDbDate(r.createdAt),
  }
}

export async function findIssueAttachmentById(
  id: string,
): Promise<IssueAttachmentRecord | null> {
  const row = db
    .prepare('SELECT * FROM "IssueAttachment" WHERE "id" = ?')
    .get(id)
  return row ? mapAttachment(row) : null
}

export async function listIssueAttachments(
  issueId: string,
): Promise<Array<IssueAttachmentRecord>> {
  return db
    .prepare(
      'SELECT * FROM "IssueAttachment" WHERE "issueId" = ? ORDER BY "createdAt" ASC, "id" ASC',
    )
    .all(issueId)
    .map(mapAttachment)
}

/**
 * Validate, store and record an upload. Throws AttachmentRejectedError before
 * anything is written when the file is refused. Uploading the same bytes again
 * (to the same issue, or staged by the same user on the same board) returns the
 * existing row.
 */
export async function storeIssueAttachment(input: {
  boardId: string
  issueId: string | null
  createdById: string
  fileName: string
  claimedMime: string
  bytes: Uint8Array
}): Promise<IssueAttachmentRecord> {
  const classified = classifyAttachment({
    fileName: input.fileName,
    claimedMime: input.claimedMime,
    bytes: input.bytes,
  })

  if (input.issueId !== null) {
    const issue = db
      .prepare('SELECT "boardId" FROM "Issue" WHERE "id" = ?')
      .get(input.issueId) as { boardId: string } | undefined
    if (!issue || issue.boardId !== input.boardId)
      throw new Error('Issue is not on this issue board')
  }

  const sha256 = sha256Hex(input.bytes)
  const existing = (
    input.issueId !== null
      ? db
          .prepare(
            'SELECT * FROM "IssueAttachment" WHERE "issueId" = ? AND "sha256" = ?',
          )
          .get(input.issueId, sha256)
      : db
          .prepare(
            `SELECT * FROM "IssueAttachment"
             WHERE "issueId" IS NULL AND "boardId" = ? AND "sha256" = ? AND "createdById" = ?`,
          )
          .get(input.boardId, sha256, input.createdById)
  ) as Row | undefined
  if (existing) {
    // A re-upload restarts the staged expiry clock, so a row the user is still
    // composing with is not swept.
    if (input.issueId === null) {
      db.prepare(
        'UPDATE "IssueAttachment" SET "createdAt" = ? WHERE "id" = ?',
      ).run(nowMs(), existing.id as string)
    }
    return mapAttachment(existing)
  }

  // Blob first, row second, with no await between: an orphan scan running in
  // this process cannot see the blob without its row.
  writeBlob(input.bytes)
  const id = genId()
  insert('IssueAttachment', {
    id,
    boardId: input.boardId,
    issueId: input.issueId,
    sha256,
    fileName: classified.fileName,
    mimeType: classified.mimeType,
    sizeBytes: input.bytes.length,
    kind: classified.kind,
    createdById: input.createdById,
    createdAt: nowMs(),
  })
  const row = db
    .prepare('SELECT * FROM "IssueAttachment" WHERE "id" = ?')
    .get(id)!
  return mapAttachment(row)
}

function removeBlobIfUnreferenced(sha256: string): boolean {
  const refs = db
    .prepare('SELECT COUNT(*) AS n FROM "IssueAttachment" WHERE "sha256" = ?')
    .get(sha256) as { n: number }
  if (Number(refs.n) > 0) return false
  removeBlob(sha256)
  return true
}

/** Remove one attachment; its blob goes too when no other row uses it. */
export async function deleteIssueAttachment(
  id: string,
): Promise<IssueAttachmentRecord> {
  const row = db
    .prepare('SELECT * FROM "IssueAttachment" WHERE "id" = ?')
    .get(id)
  if (!row) throw new Error('Attachment not found')
  const record = mapAttachment(row)
  db.prepare('DELETE FROM "IssueAttachment" WHERE "id" = ?').run(id)
  removeBlobIfUnreferenced(record.sha256)
  return record
}

/**
 * Attach the staged uploads of `creatorId` whose URL is still in `notes` to a
 * new issue. Synchronous and transaction-free: createIssue calls it inside its
 * own transaction. A staged row whose bytes an attached row of the issue already
 * holds is not claimed; its URL in the notes is rewritten to the attached row's,
 * so no embed points at a row the sweep will delete. Returns the notes to store.
 */
export function claimStagedAttachmentsSync(
  boardId: string,
  issueId: string,
  notes: string,
  creatorId: string | null,
): string {
  if (creatorId === null || notes.length === 0) return notes
  const ids = new Set<string>()
  for (const match of notes.matchAll(URL_ID)) ids.add(match[1].toLowerCase())
  let rewritten = notes
  for (const id of ids) {
    const row = db
      .prepare(
        `SELECT "sha256" FROM "IssueAttachment"
         WHERE "id" = ? AND "issueId" IS NULL AND "boardId" = ? AND "createdById" = ?`,
      )
      .get(id, boardId, creatorId) as { sha256: string } | undefined
    if (!row) continue
    const dup = db
      .prepare(
        'SELECT "id" FROM "IssueAttachment" WHERE "issueId" = ? AND "sha256" = ?',
      )
      .get(issueId, row.sha256) as { id: string } | undefined
    if (dup) {
      rewritten = rewritten.split(id).join(dup.id)
      continue
    }
    db.prepare('UPDATE "IssueAttachment" SET "issueId" = ? WHERE "id" = ?').run(
      issueId,
      id,
    )
  }
  return rewritten
}

export interface SweepResult {
  stagedRemoved: number
  blobsRemoved: number
}

/**
 * Delete unclaimed staged rows older than 24 h, then every blob no row
 * references (older than an hour, so an upload in flight is safe).
 */
export function sweepIssueAttachments(now: number = nowMs()): SweepResult {
  const stale = db
    .prepare(
      'SELECT "id", "sha256" FROM "IssueAttachment" WHERE "issueId" IS NULL AND "createdAt" < ?',
    )
    .all(now - STAGED_TTL_MS) as Array<{ id: string; sha256: string }>
  let blobsRemoved = 0
  for (const row of stale) {
    db.prepare('DELETE FROM "IssueAttachment" WHERE "id" = ?').run(row.id)
    if (removeBlobIfUnreferenced(row.sha256)) blobsRemoved++
  }

  const referenced = new Set(
    (
      db
        .prepare('SELECT DISTINCT "sha256" FROM "IssueAttachment"')
        .all() as Array<{
        sha256: string
      }>
    ).map((r) => r.sha256),
  )
  for (const blob of listBlobs()) {
    if (referenced.has(blob.sha256)) continue
    if (now - blob.modifiedMs < ORPHAN_GRACE_MS) continue
    removeBlob(blob.sha256)
    blobsRemoved++
  }
  return { stagedRemoved: stale.length, blobsRemoved }
}
