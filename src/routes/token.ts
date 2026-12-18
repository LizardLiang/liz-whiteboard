// src/routes/token.ts
// OAuth 2.1 /token endpoint — authorization_code and refresh_token grants
//
// AUTHORIZATION CODE GRANT:
//   1. Parse application/x-www-form-urlencoded body.
//   2. Look the code up WITHOUT consuming it. A static or DCR client_id resolves
//      from local data first (unknown: invalid_client); a CIMD client_id is
//      fetched only after the code is found to belong to it.
//   3. Verify client_id, redirect_uri and PKCE: SHA-256(code_verifier) === stored
//      code_challenge.
//   4. Count the request against the user and client the code belongs to.
//   5. Consume the code (single-use) and issue an RS256 access token and a refresh
//      token. A request refused before this step leaves the code usable.
//
// REFRESH TOKEN GRANT:
//   1. Verify grant_type, client_id, refresh_token.
//   2. Look the token up (peekRefreshToken). A token that names no family of this
//      client is invalid_grant, and no client is resolved for it: a CIMD client_id
//      is fetched only on behalf of a caller that holds one of that client's tokens.
//   3. Count the request per family (a rotation also per user and client), then
//      rotate: a new access token and a new refresh token are returned.

import { createFileRoute } from '@tanstack/react-router'
import type { AccessTokenResult } from '@/lib/oauth/tokens'
import { oauthError, oauthTooManyRequests } from '@/lib/oauth/http'
import { createFixedWindowRateLimiter } from '@/lib/rate-limit'
import { isCimdUrl } from '@/lib/oauth/cimd-origins'
import { grantKeyFor } from '@/lib/oauth/grants'
import { getSigningKeyPair } from '@/lib/oauth/keys'
import { getRefreshKey } from '@/lib/oauth/refresh-key'

// A request is validated before it is counted, and it is counted only against
// something the caller proves it holds, so no caller can use up the allowance of
// another:
//   - a token issued or rotated is counted per refresh-token family and per
//     (user, client): both come from a valid token or code, never from the request
//     body. An app the user authorized spends only its own allowance, and the
//     family limit bounds each login. Together they bound the refresh rows an app
//     can create.
// Nothing counts a failed request: it is answered with its own error, whatever
// other callers sent.
// A real client refreshes about once an hour, so these limits are far above use.
export const MAX_ROTATIONS_PER_FAMILY_PER_MINUTE = 30
const MAX_ISSUES_PER_USER_AND_CLIENT_PER_MINUTE = 120
const WINDOW_MS = 60_000
const _familyLimiter = createFixedWindowRateLimiter({
  max: MAX_ROTATIONS_PER_FAMILY_PER_MINUTE,
  windowMs: WINDOW_MS,
})
const _userClientLimiter = createFixedWindowRateLimiter({
  max: MAX_ISSUES_PER_USER_AND_CLIENT_PER_MINUTE,
  windowMs: WINDOW_MS,
})

/** Clears the token limiters. For tests only. */
export function _resetTokenRateLimitForTests(): void {
  _familyLimiter.reset()
  _userClientLimiter.reset()
}

function unknownClient(): Response {
  return oauthError('invalid_client', 'Unknown client_id', 401)
}

function tokenResponse(result: AccessTokenResult): Response {
  return new Response(
    JSON.stringify({
      access_token: result.accessToken,
      token_type: result.tokenType,
      expires_in: result.expiresIn,
      refresh_token: result.refreshToken,
      scope: result.scope,
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      },
    },
  )
}

/** The 429 for a user whose app was issued tokens too often, or null when within the limit. */
function userClientLimitResponse(
  userId: string,
  clientId: string,
): Response | null {
  // One app is one grant key (a CIMD app is its origin), so a client_id with a new
  // path per login does not start a new allowance.
  const key = `user:${userId}:${grantKeyFor(clientId)}`
  if (_userClientLimiter.check(key)) return null
  return oauthTooManyRequests(
    'Too many tokens were issued to this app. Try again shortly.',
    _userClientLimiter.retryAfterSeconds(key),
  )
}

export const Route = createFileRoute('/token')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        // Parse form-encoded body (OAuth 2.1 §4.1.3 requires this content-type)
        let body: URLSearchParams
        try {
          const text = await request.text()
          body = new URLSearchParams(text)
        } catch {
          return oauthError(
            'invalid_request',
            'Could not parse request body',
            400,
          )
        }

        return handleGrant(body)
      },
    },
  },
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function handleGrant(body: URLSearchParams): Promise<Response> | Response {
  const grantType = body.get('grant_type') ?? ''
  if (grantType === 'authorization_code') return handleAuthCodeGrant(body)
  if (grantType === 'refresh_token') return handleRefreshTokenGrant(body)
  return oauthError(
    'unsupported_grant_type',
    `Unsupported grant_type: ${grantType}`,
    400,
  )
}

async function handleAuthCodeGrant(body: URLSearchParams): Promise<Response> {
  const code = body.get('code') ?? ''
  const clientId = body.get('client_id') ?? ''
  const redirectUri = body.get('redirect_uri') ?? ''
  const codeVerifier = body.get('code_verifier') ?? ''

  if (!code) return oauthError('invalid_request', 'code is required')
  if (!clientId) return oauthError('invalid_request', 'client_id is required')
  if (!redirectUri)
    return oauthError('invalid_request', 'redirect_uri is required')
  if (!codeVerifier)
    return oauthError('invalid_request', 'code_verifier is required')

  const { getOAuthConfig } = await import('@/lib/oauth/config')
  const { resolveClient } = await import('@/lib/oauth/resolve-client')
  const { peekAuthCode, consumeAuthCode } = await import('@/lib/oauth/codes')
  const config = getOAuthConfig()

  // A static or DCR client resolves from local data. A CIMD client_id is a URL the
  // caller chose and resolving it fetches it, so it waits until a code issued to
  // that very client_id is held.
  if (!isCimdUrl(clientId) && !(await resolveClient(clientId))) {
    return unknownClient()
  }

  const authCode = peekAuthCode(code)
  if (!authCode) {
    return oauthError(
      'invalid_grant',
      'Authorization code is invalid, expired, or already used',
    )
  }

  // Verify client_id matches what was used at /authorize
  if (authCode.clientId !== clientId) {
    return oauthError('invalid_grant', 'client_id mismatch')
  }

  // Same resolver as /authorize (CIMD → static → DCR DB), for a CIMD client now
  // that the code is known to belong to it.
  if (isCimdUrl(clientId) && !(await resolveClient(clientId))) {
    return unknownClient()
  }

  // Verify redirect_uri matches the value bound to the code at /authorize
  // (RFC 6749 §4.1.3 anti-injection check). This is an exact match against the
  // SAME request's own value stored in the auth code — not against the
  // client's registered redirectUris list — so redirectUriAllowed()'s any-port
  // loopback tolerance doesn't apply here (both sides come from one flow).
  if (authCode.redirectUri !== redirectUri) {
    return oauthError('invalid_grant', 'redirect_uri mismatch')
  }

  // Verify PKCE code_verifier against stored challenge
  const { verifyS256 } = await import('@/lib/oauth/pkce')
  if (!verifyS256(codeVerifier, authCode.codeChallenge)) {
    return oauthError(
      'invalid_grant',
      'PKCE code_verifier does not match code_challenge',
    )
  }

  // A refresh key or signing key that cannot be loaded fails here, with the code
  // still usable and before the limiter counts the request.
  getRefreshKey()
  await getSigningKeyPair()

  const limited = userClientLimitResponse(authCode.userId, clientId)
  if (limited) return limited

  // Every check passed: spend the code. A concurrent request may have spent it
  // since the look-up above.
  if (!consumeAuthCode(code)) {
    return oauthError(
      'invalid_grant',
      'Authorization code is invalid, expired, or already used',
    )
  }

  // Issue tokens
  const { issueTokens } = await import('@/lib/oauth/tokens')
  const result = await issueTokens(
    {
      userId: authCode.userId,
      clientId,
      scope: authCode.scope,
      resource: authCode.resource,
    },
    config,
  )

  console.log(
    `[oauth/token] Issued access token for user=${authCode.userId} client=${clientId}`,
  )

  return tokenResponse(result)
}

async function handleRefreshTokenGrant(
  body: URLSearchParams,
): Promise<Response> {
  const refreshToken = body.get('refresh_token') ?? ''
  const clientId = body.get('client_id') ?? ''

  if (!refreshToken)
    return oauthError('invalid_request', 'refresh_token is required')
  if (!clientId) return oauthError('invalid_request', 'client_id is required')

  const { getOAuthConfig } = await import('@/lib/oauth/config')
  const { resolveClient } = await import('@/lib/oauth/resolve-client')
  const { peekRefreshToken, rotateRefreshToken } = await import(
    '@/lib/oauth/tokens'
  )
  const config = getOAuthConfig()

  // A refresh key or signing key that cannot be loaded fails here, before any row
  // is read or written: a rotation writes its row before it signs, and a legacy
  // token is spent by its first rotation.
  getRefreshKey()
  await getSigningKeyPair()

  const invalidGrant = () =>
    oauthError('invalid_grant', 'Refresh token is invalid or expired')

  // The token's family and user, or null when it names no family of this client
  // (unknown, forged, expired). Only a holder of a real token gets past here to a
  // client that must be fetched, and only a rotation that would write is counted.
  const owner = peekRefreshToken(refreshToken, clientId)
  if (!owner) {
    if (!isCimdUrl(clientId) && !(await resolveClient(clientId))) {
      return unknownClient()
    }
    return invalidGrant()
  }

  if (owner.kind === 'reuse') {
    // A used token outside the grace window: the family is revoked.
    await rotateRefreshToken(refreshToken, clientId, config)
    return invalidGrant()
  }

  // forRefresh: true (W4 fix) — a transient CIMD-origin outage (e.g. claude.ai
  // blip) must not reject an otherwise-valid refresh token; falls back to the
  // last-known-good resolved client. Never set for /authorize or the
  // authorization_code grant (see handleAuthCodeGrant above).
  const client = await resolveClient(clientId, { forRefresh: true })
  if (!client) {
    return unknownClient()
  }

  // Every answer signs an access token, so each counts against its login. Only a
  // rotation writes a row and counts against the user and app as well.
  const familyKey = `family:${owner.familyId}`
  if (!_familyLimiter.check(familyKey)) {
    return oauthTooManyRequests(
      'This token was refreshed too often. Try again shortly.',
      _familyLimiter.retryAfterSeconds(familyKey),
    )
  }
  if (owner.kind === 'live') {
    const limited = userClientLimitResponse(owner.userId, clientId)
    if (limited) return limited
  }

  const result = await rotateRefreshToken(refreshToken, clientId, config)

  if (!result) {
    return invalidGrant()
  }

  // Bookkeeping only: the client already holds its new token.
  try {
    const { touchAuthorized } = await import('@/lib/oauth/clients')
    touchAuthorized(clientId)
  } catch (error) {
    console.warn('[oauth/token] could not stamp client use', error)
  }

  console.log(`[oauth/token] Rotated refresh token for client=${clientId}`)

  return tokenResponse(result)
}
