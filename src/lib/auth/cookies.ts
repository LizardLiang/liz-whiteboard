// src/lib/auth/cookies.ts
// Cookie utilities for session management
//
// `Secure` is decided PER REQUEST (see `isSecureRequest`): a cookie set over
// https is Secure and named `__Host-session_token`; one set over plain HTTP
// (LAN, localhost) keeps the name `session_token` and no Secure flag, because
// a Secure cookie would never be sent back.
//
// Which name is READ follows the same per-request scheme. A cookie that a
// network attacker or a sibling subdomain can write is never honoured over
// https, so a request that proves https authenticates ONLY from
// `__Host-session_token`; a plain `session_token` on it is ignored, cleared,
// and the session behind it is ended (`settleSessionCookies`). A plain cookie
// is never promoted to the `__Host-` name.

import { hashToken, validateSessionToken } from './session'
import type { AuthSession, AuthUser } from './session'
import {
  deleteAuthSessionStrict,
  findAuthSessionByTokenHash,
} from '@/data/session'
import { configuredOrigins, originScheme } from '@/lib/net/origins'
import { trustedForwardedEntry } from '@/lib/net/proxy'

/** Cookie name over plain HTTP. */
const PLAIN_COOKIE = 'session_token'
/**
 * Cookie name over https. The `__Host-` prefix makes a browser accept it only
 * when it is Secure, has Path=/ and no Domain, so a network attacker or a
 * sibling subdomain cannot plant or shadow it.
 */
const HOST_COOKIE = '__Host-session_token'

/** What a request shows about its scheme: proven https, proven http, or nothing. */
export type RequestScheme = 'https' | 'http' | null

/** The session cookies in one Cookie header, every value, in header order. */
function scanSessionCookies(cookieHeader: string | null): {
  host: Array<string>
  plain: Array<string>
} {
  const found = { host: [] as Array<string>, plain: [] as Array<string> }
  if (!cookieHeader) return found
  for (const part of cookieHeader.split(';')) {
    const entry = part.trim()
    if (entry.startsWith(`${HOST_COOKIE}=`)) {
      const value = entry.slice(HOST_COOKIE.length + 1)
      if (value) found.host.push(value)
    } else if (entry.startsWith(`${PLAIN_COOKIE}=`)) {
      const value = entry.slice(PLAIN_COOKIE.length + 1)
      if (value) found.plain.push(value)
    }
  }
  return found
}

/**
 * The session token a Cookie header carries for a request of this scheme.
 *   https: only `__Host-session_token`.
 *   http: only `session_token`, and only one of them (two means one was planted
 *     by a cookie-tossing sibling, so the request is unauthenticated).
 *   unknown (no Origin and no trusted forwarded proto, e.g. a page GET with no
 *     TRUST_PROXY): `__Host-` when present, else a single plain cookie. This
 *     read sets no cookie, and every HTTP POST carries an Origin, so no POST is
 *     authenticated by a plain cookie on an https site. A socket handshake that
 *     sends no Origin (polling-first, no TRUST_PROXY) can still be read this
 *     way; set TRUST_PROXY behind a proxy to close it.
 * Every reader of the session token goes through this function.
 *
 * @param cookieHeader - Value of the Cookie request header (or null)
 * @param scheme - What the request proves about its scheme (`requestScheme`)
 * @returns Raw session token string, or null if none applies
 */
export function parseSessionCookie(
  cookieHeader: string | null,
  scheme: RequestScheme = null,
): string | null {
  const { host, plain } = scanSessionCookies(cookieHeader)
  const onlyPlain = plain.length === 1 ? plain[0] : null
  if (scheme === 'https') return host[0] ?? null
  if (scheme === 'http') return onlyPlain
  return host[0] ?? onlyPlain
}

/**
 * Every distinct session token in a Cookie header under either name, __Host-
 * first. Logout ends all of them: a cookie left beside the one in use still
 * names a live session, and the response clears both names.
 */
export function parseSessionCookies(
  cookieHeader: string | null,
): Array<string> {
  const { host, plain } = scanSessionCookies(cookieHeader)
  return [...new Set([...host, ...plain])]
}

/**
 * Extract and validate the session from a Request object's Cookie header.
 *
 * @param request - Web API Request object
 * @returns { user, session } or null
 */
export async function getSessionFromCookie(
  request: Request,
): Promise<{ user: AuthUser; session: AuthSession } | null> {
  const token = parseSessionCookie(
    request.headers.get('cookie'),
    requestScheme(request),
  )
  if (!token) return null
  return validateSessionToken(token)
}

/**
 * The scheme the browser used, from request evidence only: the `Origin` header
 * (a browser sends it on every POST and page script cannot forge it; a missing
 * value or `null` is unknown), then the `x-forwarded-proto` entry the outermost
 * trusted proxy wrote, only when TRUST_PROXY names a trusted hop. Null when the
 * request says nothing. `request.url` is not consulted: the adapter builds it
 * from any `x-forwarded-proto` and the app never terminates TLS itself.
 */
export function requestSchemeOf(
  origin: string | null | undefined,
  forwardedProto: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): RequestScheme {
  const scheme = originScheme(origin)
  if (scheme) return scheme
  const proto = trustedForwardedEntry(
    forwardedProto,
    env.TRUST_PROXY,
  )?.toLowerCase()
  return proto === 'https' || proto === 'http' ? proto : null
}

/** `requestSchemeOf` for a Request. */
export function requestScheme(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): RequestScheme {
  return requestSchemeOf(
    request.headers.get('origin'),
    request.headers.get('x-forwarded-proto'),
    env,
  )
}

/**
 * True when the cookie for this response must be Secure: the request's own
 * evidence (`requestScheme`), else the configured origins (APP_BASE_URL,
 * CLIENT_URL), all of them https. Decided per request, so one deployment
 * serves an https user and a plain-http LAN user each correctly.
 */
function isSecureRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const scheme = requestScheme(request, env)
  if (scheme) return scheme === 'https'
  const origins = [...configuredOrigins(env)]
  return origins.length > 0 && origins.every((o) => o.startsWith('https://'))
}

function formatCookie(
  name: string,
  value: string,
  maxAge: number,
  secure: boolean,
): string {
  return `${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`
}

/**
 * Build a Set-Cookie header value for the session token. HttpOnly and
 * SameSite=Lax are always set; over https the cookie is `__Host-session_token`
 * with Secure, otherwise `session_token` without it.
 *
 * @param token - Raw session token
 * @param rememberMe - true = 30-day Max-Age; false = 24-hour Max-Age
 * @param request - The request being answered, for the https decision
 * @returns Set-Cookie header value string
 */
export function buildSetCookieHeader(
  token: string,
  rememberMe: boolean,
  request: Request,
): string {
  const maxAge = rememberMe ? 30 * 24 * 60 * 60 : 24 * 60 * 60
  const secure = isSecureRequest(request)
  return formatCookie(
    secure ? HOST_COOKIE : PLAIN_COOKIE,
    token,
    maxAge,
    secure,
  )
}

/**
 * Build the Set-Cookie header values that clear the session cookie under both
 * names. A browser drops the `__Host-` clear when the request was plain http,
 * and it never sends that cookie over http in the first place.
 */
export function buildClearCookieHeaders(request: Request): Array<string> {
  const secure = isSecureRequest(request)
  return [
    formatCookie(HOST_COOKIE, '', 0, true),
    formatCookie(PLAIN_COOKIE, '', 0, secure),
  ]
}

/**
 * What to do about plain `session_token` cookies a request carries that it must
 * not trust, or null when there is nothing to do.
 *   https proof: every plain cookie is untrusted. It is cleared, and its
 *     session is ended: the token travelled (or could have travelled) over
 *     plain http, or was planted. Ending it also stops a planted token (the
 *     attacker's own session) from outliving the clear.
 *   http proof with more than one plain cookie: one was planted by a sibling
 *     subdomain. Cleared; no session is ended, since the victim's own token may
 *     be one of them.
 */
export function untrustedCookiePlan(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): { clear: Array<string>; endTokens: Array<string> } | null {
  const { plain } = scanSessionCookies(request.headers.get('cookie'))
  if (plain.length === 0) return null
  const scheme = requestScheme(request, env)
  if (scheme === 'https') {
    return {
      clear: [formatCookie(PLAIN_COOKIE, '', 0, true)],
      endTokens: [...new Set(plain)],
    }
  }
  if (scheme === 'http' && plain.length > 1) {
    return { clear: [formatCookie(PLAIN_COOKIE, '', 0, false)], endTokens: [] }
  }
  return null
}

/** Add Set-Cookie values to the response of the running server function. */
export async function appendSetCookies(values: Array<string>): Promise<void> {
  const { getResponseHeaders } = await import('@tanstack/react-start/server')
  const headers = getResponseHeaders() as unknown as Headers
  for (const value of values) headers.append('Set-Cookie', value)
}

async function endSessionByRawToken(token: string): Promise<void> {
  const session = await findAuthSessionByTokenHash(hashToken(token))
  if (!session) return
  await deleteAuthSessionStrict(session.id)
  const { disconnectSession } = await import('./socket-guard')
  disconnectSession(session.id)
}

/**
 * Call at the start of every handler that reads the session cookie: apply
 * `untrustedCookiePlan` to the response of the running server function. The
 * clear goes out once; after it the browser no longer sends the cookie. A
 * session that cannot be ended is logged and does not fail the request: the
 * cookie is not honoured either way.
 */
export async function settleSessionCookies(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const plan = untrustedCookiePlan(request, env)
  if (!plan) return
  await appendSetCookies(plan.clear)
  for (const token of plan.endTokens) {
    try {
      await endSessionByRawToken(token)
    } catch (error) {
      console.error(
        '[auth] Could not end a session sent in a plain cookie:',
        error,
      )
    }
  }
}
