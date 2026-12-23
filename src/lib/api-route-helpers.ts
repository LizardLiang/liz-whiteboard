// src/lib/api-route-helpers.ts
// The parts every collab-JWT route (/api/issue-boards, /api/canvas-boards,
// /api/mcp-lifecycle, /api/table-references) shares: JSON responses, the two rate-limit
// buckets, the bearer-token prologue, a size-capped JSON body read, and the one 403 answer.
//
// Rate limit: 120/60s per JWT subject (the real per-actor budget), counted after the token is
// verified. Only a request whose token is missing or refused is counted against the address
// (600/60s, then 429). `extractClientIp` answers the TCP peer's own address unless that peer is
// listed in TRUSTED_PROXY_IPS, and the MCP server calls these routes directly with no
// x-forwarded-for, so every MCP user arrives from one address: a limit there on all requests
// would let one person use up the allowance of everyone. A valid token never reads that count.
import type { TokenStamp } from '@/lib/oauth/token-version'
import type { z } from 'zod'
import { createFixedWindowRateLimiter, extractClientIp } from '@/lib/rate-limit'

/** The largest JSON body a lifecycle route reads. The biggest real field is 32 KB of notes. */
export const MAX_JSON_BODY_BYTES = 256 * 1024

export function jsonOk(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  })
}

export function jsonError(
  error: string,
  message: string,
  status: number,
  extraHeaders: Record<string, string> = {},
  extra: Record<string, unknown> = {},
): Response {
  return new Response(
    JSON.stringify({ error, error_description: message, message, ...extra }),
    {
      status,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...extraHeaders,
      },
    },
  )
}

/** The one 403 message, shared by the HTTP routes and the upload route. */
export const FORBIDDEN_MESSAGE =
  'You do not have access to perform this action, or it does not exist.'

/**
 * The answer for a row that does not exist and for a row the caller may not touch. One
 * response for both, so a holder of a valid token cannot probe which ids exist (SEC-ERR-03).
 */
export function forbiddenResponse(): Response {
  return jsonError('FORBIDDEN', FORBIDDEN_MESSAGE, 403)
}

/** First Zod issue, rendered as "<path>: <message>" without echoing the value. */
export function formatZodIssue(error: z.ZodError): string {
  const rendered = error.issues
    .slice(0, 1)
    .map((issue) => {
      const path = issue.path.join('.')
      return path ? `${path}: ${issue.message}` : issue.message
    })
    .join('')
  return rendered || 'Invalid request body'
}

/**
 * The two in-process rate-limit buckets of one route. checkIp counts against an
 * address: the collab-JWT routes give it failed credentials only.
 */
export function createRouteRateLimits(opts: { userMax?: number } = {}) {
  const ip = createFixedWindowRateLimiter({ max: 600, windowMs: 60_000 })
  const user = createFixedWindowRateLimiter({
    max: opts.userMax ?? 120,
    windowMs: 60_000,
  })
  return {
    checkIp: (key: string) => ip.check(key),
    checkUser: (key: string) => user.check(key),
    reset: () => {
      ip.reset()
      user.reset()
    },
  }
}

export type RouteRateLimits = ReturnType<typeof createRouteRateLimits>

/**
 * The answer to a request with no valid token, counted against its address:
 * `refusal`, or 429 once the address has failed too often. A check that could
 * not be made (503) is not the caller's failure and is not counted.
 */
export function countFailedAuth(
  request: Request,
  limits: Pick<RouteRateLimits, 'checkIp'>,
  refusal: Response,
): Response {
  if (refusal.status !== 401 || limits.checkIp(extractClientIp(request))) {
    return refusal
  }
  return jsonError(
    'too_many_requests',
    'Rate limit exceeded. Try again in 60 seconds.',
    429,
    { 'Retry-After': '60' },
  )
}

/**
 * Bearer-token check and per-user budget. Returns the acting user (the JWT `sub`, never a
 * body field) or the response to send.
 */
export async function authenticateCollabRequest(
  request: Request,
  limits: RouteRateLimits,
): Promise<{ userId: string } | { response: Response }> {
  const authHeader = request.headers.get('authorization') ?? ''
  const [scheme, token] = authHeader.split(' ')
  if (scheme.toLowerCase() !== 'bearer' || !token) {
    return {
      response: countFailedAuth(
        request,
        limits,
        jsonError(
          'invalid_token',
          'Authorization: Bearer <collab token> is required.',
          401,
        ),
      ),
    }
  }

  const subject = await collabTokenSubject(token)
  if (subject instanceof Response) {
    return { response: countFailedAuth(request, limits, subject) }
  }
  const userId = subject.userId

  if (!limits.checkUser(userId)) {
    return {
      response: jsonError(
        'too_many_requests',
        'Rate limit exceeded for this user. Try again in 60 seconds.',
        429,
        { 'Retry-After': '60' },
      ),
    }
  }
  return { userId }
}

/**
 * The user a collab token names with the stamp it carries, or the response to
 * send: 401 for a token that is not valid, 503 when it could not be checked.
 */
export async function collabTokenSubject(
  token: string,
): Promise<({ userId: string } & TokenStamp) | Response> {
  const { validateCollabToken } = await import('@/lib/oauth/collab-verify')
  const { TokenCheckUnavailableError } =
    await import('@/lib/oauth/token-version')
  try {
    const { sub, exp: _exp, ...stamp } = await validateCollabToken(token)
    return { userId: sub, ...stamp }
  } catch (error) {
    if (error instanceof TokenCheckUnavailableError) {
      return jsonError('temporarily_unavailable', error.message, 503)
    }
    // The verifier's message names the failing claim; it is never passed on.
    return invalidToken()
  }
}

/** The answer for a bearer token that is not, or is no longer, valid. */
export function invalidToken(): Response {
  return jsonError(
    'invalid_token',
    'The collaboration token is not valid.',
    401,
  )
}

/**
 * Null while the request's bearer token is valid, else the response to send. A
 * route asks again once the body has arrived, because the token can expire or
 * be ended while it does.
 */
export async function bearerRefusal(
  request: Request,
): Promise<Response | null> {
  const [, token] = (request.headers.get('authorization') ?? '').split(' ')
  if (!token) return invalidToken()
  const subject = await collabTokenSubject(token)
  return subject instanceof Response ? subject : null
}

/** `readJsonBody`, refused when the bearer token expired while the body arrived. */
export async function readCollabJsonBody(
  request: Request,
): Promise<{ body: unknown } | { response: Response }> {
  const read = await readJsonBody(request)
  if ('response' in read) return read
  const refusal = await bearerRefusal(request)
  if (refusal) return { response: refusal }
  return read
}

/** The client closed the connection before the whole body arrived. */
export class RequestBodyAbortedError extends Error {
  constructor() {
    super('The request body was not fully received')
    this.name = 'RequestBodyAbortedError'
  }
}

/**
 * Reads the body, giving up the moment it passes `limit`. The count is of the bytes actually
 * received, so a chunked body or one with a false Content-Length is stopped too. Returns null
 * when the limit was passed; the rest of the stream is cancelled unread. Throws
 * RequestBodyAbortedError when the client drops the connection mid-body.
 */
export async function readBodyWithLimit(
  request: Request,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (request.body === null) return new Uint8Array(0)
  const reader = request.body.getReader()
  const chunks: Array<Uint8Array> = []
  let total = 0
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>
    try {
      chunk = await reader.read()
    } catch {
      throw new RequestBodyAbortedError()
    }
    const { done, value } = chunk
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

/** The JSON body of a request, capped at MAX_JSON_BODY_BYTES, or the response to send. */
export async function readJsonBody(
  request: Request,
): Promise<{ body: unknown } | { response: Response }> {
  const contentType = request.headers.get('content-type') ?? ''
  if (!contentType.includes('application/json')) {
    return {
      response: jsonError(
        'invalid_request',
        'Content-Type must be application/json',
        400,
      ),
    }
  }
  const declared = Number(request.headers.get('content-length'))
  const tooLarge = {
    response: jsonError(
      'payload_too_large',
      'The request body is larger than 256 KB.',
      413,
    ),
  }
  if (Number.isFinite(declared) && declared > MAX_JSON_BODY_BYTES) {
    return tooLarge
  }
  let bytes: Uint8Array | null
  try {
    bytes = await readBodyWithLimit(request, MAX_JSON_BODY_BYTES)
  } catch (error) {
    if (!(error instanceof RequestBodyAbortedError)) throw error
    return {
      response: jsonError(
        'invalid_request',
        'Could not read the request body',
        400,
      ),
    }
  }
  if (bytes === null) return tooLarge
  try {
    return { body: JSON.parse(new TextDecoder().decode(bytes)) as unknown }
  } catch {
    return {
      response: jsonError(
        'invalid_request',
        'Could not parse request body',
        400,
      ),
    }
  }
}
