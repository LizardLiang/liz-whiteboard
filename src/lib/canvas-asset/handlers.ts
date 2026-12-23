// src/lib/canvas-asset/handlers.ts
// Request handlers for the canvas image upload/serve routes. Kept out of
// src/routes/api/canvas-assets*.ts for the reason src/lib/share/canvas-handlers.ts
// documents: the route files are scanned by the client bundle transform, and
// the data-layer imports here must stay out of the browser bundle.
//
// SECURITY MODEL
//   - Upload: either a same-origin request with a session cookie, or a
//     server-to-server request with `Authorization: Bearer <collab JWT>` (the
//     MCP server; CSRF does not apply to a header a browser will not attach on
//     its own, so the origin check is skipped for it). Both need EDITOR on the
//     board's project (checked before the body is read). Every denial is
//     404 (SEC-ERR-03), so a caller cannot tell "no such board" from "no
//     access". The file type comes from the file's own bytes, never from the
//     client-sent MIME type; SVG is refused because an SVG is a script
//     container on our own origin. Every accepted image is then decoded and
//     re-encoded (sanitize.ts), so only pixels are stored.
//   - Serve: the board comes from the stored row EXCLUSIVELY. The request
//     never names a board, so a token for board A cannot read board B's asset.
//     Access is one of: a session with VIEWER on the board, a live canvas
//     share-link token for the board, or a render token for the board whose
//     subject still has VIEWER.

import { MAX_ASSET_BYTES, MAX_UPLOAD_BODY_BYTES } from './limits'
import {
  ImageDecodeError,
  SanitizerUnavailableError,
  sanitizeImage,
} from './sanitize'
import {
  RequestBodyAbortedError,
  readBodyWithLimit,
} from '@/lib/api-route-helpers'
import { getCanvasBoardProjectId } from '@/data/resolve-project'
import { findEffectiveRole } from '@/data/permission'
import {
  findCanvasAssetMeta,
  insertCanvasAsset,
  readCanvasAssetBytes,
} from '@/data/canvas-asset'
import { findCanvasShareLinkByTokenHash } from '@/data/canvas-board-share-link'
import { hasMinimumRole } from '@/lib/auth/permissions'
import { getSessionFromCookie } from '@/lib/auth/cookies'
import { hashOpaqueToken } from '@/lib/auth/opaque-token'
import { classifyShareDenial } from '@/lib/share/canvas-handlers'
import { verifyRenderToken } from '@/lib/render/render-token'
import { TokenCheckUnavailableError } from '@/lib/oauth/token-version'
import { createFixedWindowRateLimiter } from '@/lib/rate-limit'
import { isSameOriginRequest } from '@/lib/net/origins'

export { MAX_ASSET_BYTES, MAX_UPLOAD_BODY_BYTES }

/** Uploads one user may have reading their body at the same moment. */
const MAX_UPLOADS_IN_FLIGHT = 3
const _inFlight = new Map<string, number>()

/** Clears the in-flight counters. For tests only. */
export function _resetUploadInFlightForTests(): void {
  _inFlight.clear()
}

const _uploadRateLimiter = createFixedWindowRateLimiter({
  max: 60,
  windowMs: 60_000,
})

/** Per-user upload budget. Exported for unit tests only. */
export function checkUploadRateLimit(userId: string): boolean {
  return _uploadRateLimiter.check(userId)
}

/** Clears the upload rate limiter. For tests only. */
export function _resetUploadRateLimitForTests(): void {
  _uploadRateLimiter.reset()
}

export type AssetMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/**
 * The image type a file's leading bytes declare, or null when they declare
 * none of PNG, JPEG, WebP or GIF.
 */
export function sniffImageMime(bytes: Uint8Array): AssetMime | null {
  const startsWith = (sig: Array<number>, offset = 0) =>
    bytes.length >= offset + sig.length &&
    sig.every((b, i) => bytes[offset + i] === b)
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png'
  }
  if (startsWith([0xff, 0xd8, 0xff])) return 'image/jpeg'
  // "GIF87a" / "GIF89a"
  if (
    startsWith([0x47, 0x49, 0x46, 0x38]) &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif'
  }
  // "RIFF" <size> "WEBP"
  if (
    startsWith([0x52, 0x49, 0x46, 0x46]) &&
    startsWith([0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return 'image/webp'
  }
  return null
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  })
}

function notFound(): Response {
  return json({ error: 'NOT_FOUND', message: 'Not found.' }, 404)
}

/** POST /api/canvas-assets?boardId=<id> — multipart `file`. */
export async function handleCanvasAssetUpload(
  request: Request,
): Promise<Response> {
  if (parseBearer(request) === null && !isSameOriginRequest(request)) {
    return json(
      { error: 'FORBIDDEN', message: 'Cross-origin uploads are refused.' },
      403,
    )
  }
  const uploader = await uploaderOf(request)
  if (uploader instanceof Response) return uploader
  const userId = uploader

  if (!checkUploadRateLimit(userId)) {
    return tooMany('Too many uploads. Try again in 60 seconds.')
  }

  // Authorise BEFORE reading the body, so a caller without access cannot make
  // the server buffer megabytes it will then refuse.
  const boardId = new URL(request.url).searchParams.get('boardId')
  if (!boardId) {
    return json(
      { error: 'INVALID_REQUEST', message: 'boardId is required.' },
      400,
    )
  }
  if (!(await mayUpload(userId, boardId))) return notFound()

  const running = _inFlight.get(userId) ?? 0
  if (running >= MAX_UPLOADS_IN_FLIGHT) {
    return tooMany(
      'Too many uploads at once. Wait for one to finish.',
      'UPLOADS_IN_FLIGHT',
      '1',
    )
  }
  _inFlight.set(userId, running + 1)
  try {
    return await receiveUpload(request, boardId, userId)
  } finally {
    const left = (_inFlight.get(userId) ?? 1) - 1
    if (left <= 0) _inFlight.delete(userId)
    else _inFlight.set(userId, left)
  }
}

/**
 * The user the upload's bearer token or session cookie names now, or the
 * response to send: 401, or 503 when a token could not be checked. Asked before the body is read and again before the write.
 */
async function uploaderOf(request: Request): Promise<string | Response> {
  const bearer = parseBearer(request)
  if (bearer !== null) {
    let subject: string | null
    try {
      subject = await bearerSubject(bearer)
    } catch (error) {
      if (!(error instanceof TokenCheckUnavailableError)) throw error
      return json(
        { error: 'SERVICE_UNAVAILABLE', message: error.message },
        503,
      )
    }
    if (subject) return subject
    return json(
      {
        error: 'invalid_token',
        message: 'The collaboration token is not valid.',
      },
      401,
    )
  }
  const auth = await getSessionFromCookie(request)
  if (auth) return auth.user.id
  return json({ error: 'UNAUTHENTICATED', message: 'Sign in required.' }, 401)
}

/** Whether the user is EDITOR or more on the board's project. */
async function mayUpload(userId: string, boardId: string): Promise<boolean> {
  const projectId = await getCanvasBoardProjectId(boardId)
  if (!projectId) return false
  return hasMinimumRole(await findEffectiveRole(userId, projectId), 'EDITOR')
}

/** The token of an `Authorization: Bearer <token>` header, or null when absent. */
function parseBearer(request: Request): string | null {
  const header = request.headers.get('authorization')
  if (header === null) return null
  const [scheme, token] = header.split(' ')
  if (scheme.toLowerCase() !== 'bearer') return null
  return token || ''
}

/** The user a collab-audience JWT names, or null when the token is not valid. */
async function bearerSubject(token: string): Promise<string | null> {
  if (!token) return null
  const { validateCollabToken } = await import('@/lib/oauth/collab-verify')
  try {
    return (await validateCollabToken(token)).sub
  } catch (error) {
    if (error instanceof TokenCheckUnavailableError) throw error
    return null
  }
}

function tooMany(
  message: string,
  code = 'RATE_LIMITED',
  retryAfter = '60',
): Response {
  return new Response(JSON.stringify({ error: code, message }), {
    status: 429,
    headers: {
      'Content-Type': 'application/json',
      'Retry-After': retryAfter,
      'Cache-Control': 'no-store',
    },
  })
}

async function receiveUpload(
  request: Request,
  boardId: string,
  userId: string,
): Promise<Response> {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_UPLOAD_BODY_BYTES) {
    return tooLarge()
  }

  const contentType = request.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    return json(
      { error: 'INVALID_REQUEST', message: 'Expected multipart/form-data.' },
      400,
    )
  }

  let raw: Uint8Array<ArrayBuffer> | null
  try {
    raw = await readBodyWithLimit(request, MAX_UPLOAD_BODY_BYTES)
  } catch (error) {
    if (!(error instanceof RequestBodyAbortedError)) throw error
    return json(
      { error: 'INVALID_REQUEST', message: 'Could not read the upload.' },
      400,
    )
  }
  if (raw === null) return tooLarge()

  let form: FormData
  try {
    form = await new Response(raw, {
      headers: { 'Content-Type': contentType },
    }).formData()
  } catch {
    return json(
      { error: 'INVALID_REQUEST', message: 'Could not parse the upload.' },
      400,
    )
  }

  const file = form.get('file')
  if (!(file instanceof Blob)) {
    return json({ error: 'INVALID_REQUEST', message: 'file is required.' }, 400)
  }

  if (file.size > MAX_ASSET_BYTES) return tooLarge()
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.byteLength === 0) {
    return json(
      { error: 'INVALID_REQUEST', message: 'The file is empty.' },
      400,
    )
  }
  const mime = sniffImageMime(bytes)
  if (!mime) {
    return json(
      {
        error: 'UNSUPPORTED_TYPE',
        message: 'Only PNG, JPEG, WebP and GIF images are accepted.',
      },
      415,
    )
  }

  let clean
  try {
    clean = await sanitizeImage(bytes, mime)
  } catch (error) {
    if (error instanceof ImageDecodeError) {
      if (error.tooLarge) {
        return json(
          {
            error: 'TOO_LARGE',
            message: 'Images must be at most 100 megapixels.',
          },
          413,
        )
      }
      return json(
        {
          error: 'UNSUPPORTED_TYPE',
          message: 'The file is not a valid image.',
        },
        415,
      )
    }
    if (error instanceof SanitizerUnavailableError) {
      console.error('[canvas-asset] image decoder unavailable:', error.cause)
      return json(
        {
          error: 'SERVICE_UNAVAILABLE',
          message: 'Image uploads are unavailable right now.',
        },
        503,
      )
    }
    throw error
  }

  // Asked again, now that the body is here: the session or token may have ended,
  // or the role may be gone, while it arrived and was re-encoded.
  const uploader = await uploaderOf(request)
  if (uploader instanceof Response) return uploader
  if (uploader !== userId || !(await mayUpload(userId, boardId))) {
    return notFound()
  }

  const asset = insertCanvasAsset({
    boardId,
    mime,
    bytes: clean.bytes,
    createdByUserId: userId,
  })
  return json(
    {
      assetId: asset.id,
      mime: asset.mime,
      byteSize: asset.byteSize,
      width: clean.width,
      height: clean.height,
    },
    200,
  )
}

function tooLarge(): Response {
  return json(
    { error: 'TOO_LARGE', message: 'Images must be 10 MB or smaller.' },
    413,
  )
}

/** Whether this request may read an asset that belongs to `boardId`. */
async function mayReadBoard(
  request: Request,
  boardId: string,
): Promise<boolean> {
  const url = new URL(request.url)

  const auth = await getSessionFromCookie(request)
  if (auth) {
    const projectId = await getCanvasBoardProjectId(boardId)
    if (projectId) {
      const role = await findEffectiveRole(auth.user.id, projectId)
      if (hasMinimumRole(role, 'VIEWER')) return true
    }
  }

  const shareToken = url.searchParams.get('share')
  if (shareToken) {
    const link = await findCanvasShareLinkByTokenHash(
      hashOpaqueToken(shareToken),
    )
    if (
      link &&
      link.canvasBoardId === boardId &&
      classifyShareDenial(link) === null
    ) {
      return true
    }
  }

  const renderToken = url.searchParams.get('render')
  if (renderToken) {
    try {
      const claims = await verifyRenderToken(renderToken)
      if (claims.kind === 'canvas' && claims.boardId === boardId) {
        const projectId = await getCanvasBoardProjectId(boardId)
        if (projectId) {
          const role = await findEffectiveRole(claims.sub, projectId)
          if (hasMinimumRole(role, 'VIEWER')) return true
        }
      }
    } catch (error) {
      // A bad, expired or wrong-audience token is simply no access; a database
      // that cannot be read is a server error.
      if (error instanceof TokenCheckUnavailableError) throw error
    }
  }

  return false
}

/** GET /api/canvas-assets/:assetId?share=<token>|render=<token> */
export async function handleCanvasAssetGet(
  request: Request,
  assetId: string,
): Promise<Response> {
  const meta = findCanvasAssetMeta(assetId)
  if (!meta) return notFound()
  if (!(await mayReadBoard(request, meta.boardId))) return notFound()

  const stored = readCanvasAssetBytes(assetId)
  if (!stored) return notFound()
  return new Response(stored.bytes, {
    status: 200,
    headers: {
      'Content-Type': stored.mime,
      'Content-Length': String(stored.bytes.byteLength),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
      'Cache-Control': 'private, max-age=3600',
    },
  })
}
