// src/lib/issue-attachments/http.ts
// HTTP handlers for issue attachments, kept out of the route files so the unit
// tests call the real code path and the route modules stay thin.
//
//   POST /api/issue-attachments?boardId=<uuid>[&issueId=<uuid>]   multipart: file
//   GET  /api/issue-attachments/$id    the stored bytes
//
// Safety model (user rule, 2026-12-15: an uploaded file must never run):
//   - upload refuses SVG/HTML/XML and any image whose bytes do not match its
//     claimed type, before anything is written (validate.ts);
//   - bytes are stored inert, by hash, with no extension and mode 0o600
//     (storage.ts);
//   - every download carries nosniff, a sandboxing CSP and same-origin CORP.
//     Only a verified raster image is served inline; every other file is an
//     `application/octet-stream` attachment, so a browser saves it and never
//     renders or runs it.

import { z } from 'zod'
import {
  AttachmentRejectedError,
  DOWNLOAD_CSP,
  FILE_FALLBACK_MIME,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_UPLOAD_BODY_BYTES,
  isInlineImageMime,
} from './validate'
import { readBlob } from './storage'
import { startAttachmentSweep } from './sweep'
import {
  RequestBodyAbortedError,
  createRouteRateLimits,
  readBodyWithLimit,
} from '@/lib/api-route-helpers'
import { isSameOriginRequest } from '@/lib/net/origins'
import { extractClientIp } from '@/lib/rate-limit'
import { getSessionFromCookie } from '@/lib/auth/cookies'
import { requireServerFnRole } from '@/lib/auth/require-role'
import { emitIssueChanged } from '@/lib/issue-board/emit'
import { findIssueById } from '@/data/issue'
import {
  attachmentUrl,
  findIssueAttachmentById,
  storeIssueAttachment,
} from '@/data/issue-attachment'
import {
  getIssueAttachmentProjectId,
  getIssueBoardProjectId,
} from '@/data/resolve-project'

const _uploadLimits = createRouteRateLimits({ userMax: 60 })

/**
 * Uploads a single user may have in flight at once. The rate limiters count
 * starts per minute; this bounds memory, since each upload holds the body
 * several times over (counted chunks, their concatenation, the parsed form,
 * the file bytes) while it is read.
 */
export const MAX_UPLOADS_IN_FLIGHT_PER_USER = 2
const _uploadsInFlight = new Map<string, number>()

/** Take an upload slot for the user, or null when all of them are in use. */
function acquireUploadSlot(userId: string): (() => void) | null {
  const active = _uploadsInFlight.get(userId) ?? 0
  if (active >= MAX_UPLOADS_IN_FLIGHT_PER_USER) return null
  _uploadsInFlight.set(userId, active + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (_uploadsInFlight.get(userId) ?? 1) - 1
    if (left <= 0) _uploadsInFlight.delete(userId)
    else _uploadsInFlight.set(userId, left)
  }
}

/** Clears the rate-limit windows and in-flight counts. For tests only. */
export function _resetAttachmentRateLimitsForTests(): void {
  _uploadLimits.reset()
  _uploadsInFlight.clear()
}

/** The headers every download carries, whatever the file. */
export const DOWNLOAD_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': DOWNLOAD_CSP,
  'Cross-Origin-Resource-Policy': 'same-origin',
} as const

function json(
  body: unknown,
  status: number,
  extra: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    },
  })
}

function fail(
  error: string,
  message: string,
  status: number,
  extra: Record<string, string> = {},
): Response {
  return json({ error, message }, status, extra)
}

const idSchema = z.string().uuid()

interface UploadedBlobLike {
  size: number
  name?: string
  type: string
  arrayBuffer: () => Promise<ArrayBuffer>
}

function isBlobLike(value: unknown): value is UploadedBlobLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as UploadedBlobLike).arrayBuffer === 'function' &&
    typeof (value as UploadedBlobLike).size === 'number'
  )
}

const FORBIDDEN_UPLOAD = 'You do not have access to attach files here.'

/**
 * POST /api/issue-attachments?boardId=<uuid>[&issueId=<uuid>], multipart body with one `file`.
 * The board and issue ride in the query string so the session and the EDITOR role are checked
 * before a single byte of the body is read.
 */
export async function handleUploadRequest(request: Request): Promise<Response> {
  if (!_uploadLimits.checkIp(extractClientIp(request))) {
    return fail(
      'too_many_requests',
      'Too many uploads. Try again later.',
      429,
      {
        'Retry-After': '60',
      },
    )
  }

  // Before the session is read: the cookie alone does not show that our own
  // page sent the upload.
  if (!isSameOriginRequest(request)) {
    return fail('FORBIDDEN', 'Cross-origin uploads are refused.', 403)
  }

  const auth = await getSessionFromCookie(request)
  if (!auth) return fail('UNAUTHORIZED', 'Sign in to attach files.', 401)

  // The slot comes before the rate-limit token, so an upload refused for
  // having no free slot does not also spend a token of the per-user budget.
  const release = acquireUploadSlot(auth.user.id)
  if (release === null) {
    return fail(
      'too_many_requests',
      'Too many uploads at once. Wait for one to finish.',
      429,
      { 'Retry-After': '5' },
    )
  }
  try {
    return await checkAndReceiveUpload(request, auth.user.id)
  } finally {
    release()
  }
}

/** The checks that need the signed-in user, then the upload itself; the caller holds an upload slot. */
async function checkAndReceiveUpload(
  request: Request,
  userId: string,
): Promise<Response> {
  if (!_uploadLimits.checkUser(userId)) {
    return fail(
      'too_many_requests',
      'Too many uploads. Try again later.',
      429,
      {
        'Retry-After': '60',
      },
    )
  }

  const query = new URL(request.url).searchParams
  const boardId = idSchema.safeParse(query.get('boardId'))
  const issueRaw = query.get('issueId')
  const issueParsed =
    issueRaw === null || issueRaw === '' ? null : idSchema.safeParse(issueRaw)
  if (!boardId.success || (issueParsed !== null && !issueParsed.success)) {
    return fail('invalid_request', 'file and boardId are required.', 400)
  }

  // Role: EDITOR on the board's project, checked before the body is read. An unknown
  // board and a board the user cannot see answer the same way (SEC-ERR-03).
  if (!(await mayAttach(userId, boardId.data))) {
    return fail('FORBIDDEN', FORBIDDEN_UPLOAD, 403)
  }
  const issueIdValue = issueParsed?.success ? issueParsed.data : null
  if (
    issueIdValue !== null &&
    (await findIssueById(issueIdValue))?.boardId !== boardId.data
  ) {
    return fail('FORBIDDEN', FORBIDDEN_UPLOAD, 403)
  }

  return receiveUpload(request, userId, boardId.data, issueIdValue)
}

/** Whether the user is EDITOR or more on the board's project. */
async function mayAttach(userId: string, boardId: string): Promise<boolean> {
  try {
    await requireServerFnRole(
      userId,
      await getIssueBoardProjectId(boardId),
      'EDITOR',
    )
    return true
  } catch {
    return false
  }
}

/** Reads, validates and stores the upload body; the caller holds an upload slot. */
async function receiveUpload(
  request: Request,
  userId: string,
  boardId: string,
  issueIdValue: string | null,
): Promise<Response> {
  const contentType = request.headers.get('content-type') ?? ''
  if (!contentType.includes('multipart/form-data')) {
    return fail('invalid_request', 'Send the file as multipart/form-data.', 400)
  }
  // A declared size over the limit is refused without reading anything; the counted read
  // below catches a body that is chunked or understates its length.
  const declared = Number(request.headers.get('content-length'))
  if (
    Number.isFinite(declared) &&
    declared > MAX_ATTACHMENT_UPLOAD_BODY_BYTES
  ) {
    return fail('payload_too_large', 'The file is larger than 25 MB.', 413)
  }
  let body: Uint8Array<ArrayBuffer> | null
  try {
    body = await readBodyWithLimit(request, MAX_ATTACHMENT_UPLOAD_BODY_BYTES)
  } catch (error) {
    if (!(error instanceof RequestBodyAbortedError)) throw error
    return fail('invalid_request', 'Could not read the upload.', 400)
  }
  if (body === null) {
    return fail('payload_too_large', 'The file is larger than 25 MB.', 413)
  }

  let form: FormData
  try {
    form = await new Response(body, {
      headers: { 'content-type': contentType },
    }).formData()
  } catch {
    return fail('invalid_request', 'Could not read the upload.', 400)
  }
  const file = form.get('file')
  if (!isBlobLike(file)) {
    return fail('invalid_request', 'file and boardId are required.', 400)
  }
  if (file.size > MAX_ATTACHMENT_BYTES) {
    return fail('payload_too_large', 'The file is larger than 25 MB.', 413)
  }

  startAttachmentSweep()
  try {
    const bytes = new Uint8Array(await file.arrayBuffer())
    // Asked again, now that the body is here: the session may have ended, or
    // the role may be gone, while it arrived.
    if ((await getSessionFromCookie(request))?.user.id !== userId) {
      return fail('UNAUTHORIZED', 'Sign in to attach files.', 401)
    }
    if (!(await mayAttach(userId, boardId))) {
      return fail('FORBIDDEN', FORBIDDEN_UPLOAD, 403)
    }
    const record = await storeIssueAttachment({
      boardId,
      issueId: issueIdValue,
      createdById: userId,
      fileName: typeof file.name === 'string' ? file.name : 'attachment',
      claimedMime: file.type,
      bytes,
    })
    if (record.issueId) emitIssueChanged(record.boardId, [record.issueId])
    return json(
      {
        id: record.id,
        fileName: record.fileName,
        kind: record.kind,
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
        issueId: record.issueId,
        url: attachmentUrl(record.id),
      },
      201,
    )
  } catch (error) {
    if (error instanceof AttachmentRejectedError) {
      return fail('rejected', error.message, error.status)
    }
    console.error('[issue-attachments] upload failed', error)
    return fail('server_error', 'The upload failed.', 500)
  }
}
/** ASCII fallback plus RFC 5987 name, so any file name survives the header. */
function contentDisposition(
  disposition: 'inline' | 'attachment',
  fileName: string,
): string {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\;]/g, '_')
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
}

export async function handleDownloadRequest(
  request: Request,
  id: string,
): Promise<Response> {
  const auth = await getSessionFromCookie(request)
  if (!auth) return fail('UNAUTHORIZED', 'Sign in to open attachments.', 401)

  const parsed = idSchema.safeParse(id)
  if (!parsed.success) return fail('NOT_FOUND', 'Attachment not found.', 404)

  // One answer for "no such attachment" and "not yours" (SEC-ERR-03).
  const projectId = await getIssueAttachmentProjectId(parsed.data)
  try {
    await requireServerFnRole(auth.user.id, projectId, 'VIEWER')
  } catch {
    return fail('NOT_FOUND', 'Attachment not found.', 404)
  }
  const record = await findIssueAttachmentById(parsed.data)
  if (!record) return fail('NOT_FOUND', 'Attachment not found.', 404)

  const bytes = readBlob(record.sha256)
  if (bytes === null) return fail('NOT_FOUND', 'Attachment not found.', 404)

  // Inline only for a raster image whose stored type is on the allow list;
  // anything else is saved, never rendered.
  const inline = record.kind === 'image' && isInlineImageMime(record.mimeType)
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      ...DOWNLOAD_SECURITY_HEADERS,
      'Content-Type': inline ? record.mimeType : FILE_FALLBACK_MIME,
      'Content-Disposition': contentDisposition(
        inline ? 'inline' : 'attachment',
        record.fileName,
      ),
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'private, no-cache',
      Vary: 'Cookie',
    },
  })
}
