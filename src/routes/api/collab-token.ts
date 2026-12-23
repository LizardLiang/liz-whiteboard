// src/routes/api/collab-token.ts
// Server-to-server endpoint: issues a short-lived JWT with aud=collabResourceUri
// for use by the MCP backend when authenticating to the collab Socket.IO server.
//
// SECURITY MODEL:
//   - Caller must be the trusted MCP confidential client.
//   - Auth: client_id + client_secret in the JSON body (not a public client).
//   - `token_version`, `app_key` and `app_version` in the body (`token_iat` for a
//     token that names no app) are those of the access token the MCP server is
//     acting on; one a password reset or a disconnect has ended is refused.
//   - The returned JWT has: iss=AS issuer, aud=collabResourceUri, sub=userId,
//     exp=now+collabTokenTtl (120s), signed with the AS RS256 key.
//   - The collab server validates the JWT via the AS public key (same process).
//   - No session token is created; no DB write occurs for auth.
//
// NOT a standard OAuth grant type — this is an internal backend-to-backend
// endpoint. It satisfies the "confused deputy" constraint: the MCP server never
// forwards the client's access token (aud=MCP server) to the collab server.
// Instead it obtains a separate credential whose audience is the collab server.

import { createFileRoute } from '@tanstack/react-router'
import { readBodyWithLimit } from '@/lib/api-route-helpers'
import { createFixedWindowRateLimiter, extractClientIp } from '@/lib/rate-limit'

// ─────────────────────────────────────────────────────────────────────────────
// Two in-process rate limiters (reset on restart), both applied AFTER the secret
// is read and compared. Every MCP user's request arrives from the one address of
// the MCP server, so a limit on the address alone lets one person use up the
// tokens of everyone.
//
//   - A request with the right secret is counted against its user_id only:
//     MAX_MINTS_PER_USER_PER_MINUTE.
//   - A request with a wrong client_id or secret is counted against its address:
//     MAX_FAILURES_PER_ADDRESS_PER_MINUTE, then it is answered 429. That count
//     is never read for a right secret, so failed requests cannot block the MCP
//     server, whether or not it shares the address with them. It caps the noise
//     from a guesser; it does not stop a right guess, so MCP_CLIENT_SECRET must
//     be long and random.
// ─────────────────────────────────────────────────────────────────────────────
export const MAX_FAILURES_PER_ADDRESS_PER_MINUTE = 15
export const MAX_MINTS_PER_USER_PER_MINUTE = 60
/** The body is read before the secret is known, so it is kept small. */
const MAX_BODY_BYTES = 64 * 1024

const _failureLimiter = createFixedWindowRateLimiter({
  max: MAX_FAILURES_PER_ADDRESS_PER_MINUTE,
  windowMs: 60_000,
})
const _userLimiter = createFixedWindowRateLimiter({
  max: MAX_MINTS_PER_USER_PER_MINUTE,
  windowMs: 60_000,
})

/** Clears both in-process rate-limit maps. For tests only. */
export function _resetRateLimitsForTests(): void {
  _failureLimiter.reset()
  _userLimiter.reset()
}

function tooManyRequests(retryAfterSeconds: number): Response {
  return new Response(
    JSON.stringify({
      error: 'too_many_requests',
      error_description: `Rate limit exceeded. Try again in ${retryAfterSeconds} seconds.`,
    }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Retry-After': String(retryAfterSeconds),
      },
    },
  )
}

/** The answer to a wrong client_id or secret, counted against the address. */
function refusedClient(request: Request, description: string): Response {
  const address = extractClientIp(request)
  if (!_failureLimiter.check(address)) {
    return tooManyRequests(_failureLimiter.retryAfterSeconds(address))
  }
  return collabTokenError('invalid_client', description, 401)
}

export const Route = createFileRoute('/api/collab-token')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let rawBody: unknown
        try {
          const contentType = request.headers.get('content-type') ?? ''
          if (!contentType.includes('application/json')) {
            return collabTokenError(
              'invalid_request',
              'Content-Type must be application/json',
              400,
            )
          }
          const bytes = await readBodyWithLimit(request, MAX_BODY_BYTES)
          if (bytes === null) {
            return collabTokenError(
              'invalid_request',
              'The request body is too large',
              413,
            )
          }
          rawBody = JSON.parse(new TextDecoder().decode(bytes))
        } catch {
          return collabTokenError(
            'invalid_request',
            'Could not parse request body',
            400,
          )
        }
        // Valid JSON that is not an object (null, a number) has no fields to read.
        if (
          typeof rawBody !== 'object' ||
          rawBody === null ||
          Array.isArray(rawBody)
        ) {
          return collabTokenError(
            'invalid_request',
            'The request body must be a JSON object',
          )
        }

        // ── Type validation ────────────────────────────────────────────────────
        // Prevents Buffer.from(<non-string>) from throwing an uncaught 500 and
        // enforces a predictable contract before any secret comparison.
        const body = rawBody as Record<string, unknown>
        if (typeof body.client_id !== 'string') {
          return collabTokenError(
            'invalid_request',
            'client_id must be a string',
          )
        }
        if (typeof body.client_secret !== 'string') {
          return collabTokenError(
            'invalid_request',
            'client_secret must be a string',
          )
        }
        if (typeof body.user_id !== 'string') {
          return collabTokenError('invalid_request', 'user_id must be a string')
        }

        const client_id: string = body.client_id
        const client_secret: string = body.client_secret
        const user_id: string = body.user_id

        if (!client_id)
          return collabTokenError('invalid_request', 'client_id is required')
        if (!client_secret)
          return collabTokenError(
            'invalid_request',
            'client_secret is required',
          )
        if (!user_id)
          return collabTokenError('invalid_request', 'user_id is required')

        // Load config and validate client credentials
        const { getOAuthConfig } = await import('@/lib/oauth/config')
        const config = getOAuthConfig()

        // Reject empty secrets even in dev (forces explicit config for this endpoint)
        if (!config.mcpClientSecret) {
          return collabTokenError(
            'server_error',
            'MCP_CLIENT_SECRET is not configured',
            500,
          )
        }

        if (client_id !== config.mcpClientId) {
          return refusedClient(request, 'Unknown client_id')
        }

        // ── Constant-time secret comparison ───────────────────────────────────
        // HMAC-SHA256 both strings under the configured secret as the HMAC key,
        // then compare the two fixed-size (32-byte) digests with timingSafeEqual.
        // This eliminates the early exit on length mismatch that previously leaked
        // the expected secret's byte-length to timing-side-channel attackers.
        const { timingSafeEqual, createHmac } = await import('node:crypto')
        const hmacKey = config.mcpClientSecret
        const expectedDigest = createHmac('sha256', hmacKey)
          .update(config.mcpClientSecret)
          .digest()
        const providedDigest = createHmac('sha256', hmacKey)
          .update(client_secret)
          .digest()
        if (!timingSafeEqual(expectedDigest, providedDigest)) {
          return refusedClient(request, 'Invalid client_secret')
        }

        // What the access token the MCP server is acting on was signed under.
        // An older MCP server sends none or only the version, and gets a token
        // that names no app and that no disconnect is applied to.
        const sentVersion = body.token_version
        const sentAppKey = body.app_key
        const sentAppVersion = body.app_version
        const sentIssuedAt = body.token_iat
        for (const [name, value] of [
          ['token_version', sentVersion],
          ['app_version', sentAppVersion],
          ['token_iat', sentIssuedAt],
        ] as const) {
          if (value !== undefined && !Number.isInteger(value)) {
            return collabTokenError(
              'invalid_request',
              `${name} must be an integer`,
            )
          }
        }
        if (
          sentAppKey !== undefined &&
          (typeof sentAppKey !== 'string' || sentAppKey === '')
        ) {
          return collabTokenError(
            'invalid_request',
            'app_key must be a non-empty string',
          )
        }

        // Verify the user_id exists in the database (prevents forgery of unknown users)
        const { db } = await import('@/db')
        const userRow = db
          .prepare('SELECT "tokenVersion" FROM "User" WHERE id = ?')
          .get(user_id) as { tokenVersion: number } | undefined
        if (!userRow) {
          return collabTokenError('invalid_request', 'user_id not found', 404)
        }
        // The collaboration token is signed under the version read here, so a
        // password reset during the signing still ends it.
        const tokenVersion = Number(userRow.tokenVersion)
        const ended = () =>
          collabTokenError(
            'token_revoked',
            'The access token was ended by a password reset or a disconnect',
            401,
          )
        if (sentVersion !== undefined && sentVersion !== tokenVersion) {
          return ended()
        }
        const {
          TOKEN_VERSION_CLAIM,
          appClaims,
          appVersionOf,
          endedByDisconnectSince,
        } = await import('@/lib/oauth/token-version')
        let app: { key: string; version: number } | undefined
        // For an access token that names no app, its own issue time goes on.
        let issuedAt: number | undefined
        if (typeof sentAppKey === 'string') {
          const version = appVersionOf(user_id, sentAppKey)
          if ((sentAppVersion ?? 0) !== version) return ended()
          app = { key: sentAppKey, version }
        } else if (typeof sentIssuedAt === 'number') {
          if (endedByDisconnectSince(user_id, sentIssuedAt)) return ended()
          issuedAt = sentIssuedAt
        }

        // Counted here, so a token that a reset or a disconnect has ended spends
        // none of the user's allowance.
        if (!_userLimiter.check(user_id)) {
          return tooManyRequests(_userLimiter.retryAfterSeconds(user_id))
        }

        // Issue the collab-audience JWT
        const { getSigningKeyPair } = await import('@/lib/oauth/keys')
        const { SignJWT } = await import('jose')
        const { COLLAB_TOKEN_USE } = await import('@/lib/oauth/collab-verify')

        const { kid, privateKey } = await getSigningKeyPair()
        const now = Math.floor(Date.now() / 1000)
        const exp = now + config.collabTokenTtl

        const token = await new SignJWT({
          sub: user_id,
          token_use: COLLAB_TOKEN_USE,
          [TOKEN_VERSION_CLAIM]: tokenVersion,
          ...appClaims(app, issuedAt === undefined),
        })
          .setProtectedHeader({ alg: 'RS256', kid })
          .setIssuer(config.issuer)
          .setAudience(config.collabResourceUri)
          .setIssuedAt(Math.min(issuedAt ?? now, now))
          .setNotBefore(now)
          .setExpirationTime(exp)
          .sign(privateKey)

        // Debug-gated log: only emits when DEBUG or VERBOSE env var is set.
        // Suppressed in production to avoid logging actor identity on every issuance.
        if (process.env.DEBUG || process.env.VERBOSE) {
          console.log(
            `[collab-token] Issued collab JWT for user=${user_id} client=${client_id} aud=${config.collabResourceUri}`,
          )
        }

        return new Response(
          JSON.stringify({
            token,
            token_type: 'Bearer',
            expires_in: config.collabTokenTtl,
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
            },
          },
        )
      },
    },
  },
})

function collabTokenError(
  error: string,
  description?: string,
  status = 400,
): Response {
  return new Response(
    JSON.stringify({
      error,
      ...(description ? { error_description: description } : {}),
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      },
    },
  )
}
