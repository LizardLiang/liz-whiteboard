// src/lib/issue-attachments/upload-client.ts
// Browser side of POST /api/issue-attachments. Client-safe: no server imports.

import type { UploadedFile } from '@/components/issues/editor/uploads'

export interface UploadTarget {
  boardId: string
  /** Absent while the issue does not exist yet: the upload is staged. */
  issueId?: string
}

export interface UploadedAttachment extends UploadedFile {
  id: string
}

export async function uploadIssueAttachment(
  file: File,
  target: UploadTarget,
  doFetch: typeof fetch = fetch,
): Promise<UploadedAttachment> {
  // The board and issue ride in the query so the server can check the role before it reads the body.
  const query = new URLSearchParams({ boardId: target.boardId })
  if (target.issueId !== undefined) query.set('issueId', target.issueId)
  const body = new FormData()
  body.set('file', file, file.name)

  const response = await doFetch(`/api/issue-attachments?${query}`, {
    method: 'POST',
    body,
    credentials: 'same-origin',
  })
  if (!response.ok) {
    let message = `Upload failed (${response.status})`
    if (response.status === 401)
      message = 'Your session expired. Sign in again.'
    else {
      try {
        const payload = (await response.json()) as { message?: unknown }
        if (typeof payload.message === 'string') message = payload.message
      } catch {
        // Keep the status message.
      }
    }
    throw new Error(message)
  }
  const stored = (await response.json()) as {
    id: string
    fileName: string
    kind: 'image' | 'file'
    url: string
  }
  return {
    id: stored.id,
    fileName: stored.fileName,
    kind: stored.kind,
    url: stored.url,
  }
}
