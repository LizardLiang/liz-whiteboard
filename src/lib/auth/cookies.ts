// src/lib/auth/cookies.ts
// Cookie utilities for session management
//
// The deployment, not the request, says which hosts are https: a hostname that
// CLIENT_URL / APP_BASE_URL list with an https origin only ever accepts the
// `__Host-session_token` cookie, whatever headers the request carries. Any other host (a LAN address,
// localhost) accepts a single plain `session_token` unless the request proves
// https (an https Origin, or a trusted x-forwarded-proto), which makes it https. A cookie that a network attacker or a sibling subdomain can
// write is therefore never honoured on an https host, and a plain cookie is
// never promoted to the `__Host-` name. See `requestSchemeOf`.
//
// The cookie that is SET follows the same decision: over https it is
// `__Host-session_token` with Secure; otherwise `session_token` without it,
// because a browser would never send a Secure cookie back over plain http.

import { createUserSession, validateSessionToken } from './session'
import type { AuthSession, AuthUser } from './session'
import {
  configuredHostScheme,
  isOriginAllowed,
  originScheme,
} from '@/lib/net/origins'
import { trustedForwardedEntry } from '@/lib/net/proxy'

/** Cookie name over plain HTTP. */
const PLAIN_COOKIE = 'session_token'
/**
 * Cookie name over https. The `__Host-` prefix makes a browser accept it only
 * when it is Secure, has Path=/ and no Domain, so a network attacker or a
 * sibling subdomain cannot plant or shadow it.
 */
const HOST_COOKIE = '__Host-session_token'

/**
 * Plain session cookies one request ends. A Cookie header holds far fewer; a
 * value beyond this is ignored, and the clear that follows covers the cookie.
 */
const MAX_ENDED_PER_REQUEST = 64

/** Which session cookie a request may use. */
export type RequestScheme = 'https' | 'http'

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
 * Every reader of the session token goes through this function.
 *
 * @param cookieHeader - Value of the Cookie request header (or null)
 * @param scheme - What the request's host is served over (`requestSchemeOf`)
 * @returns Raw session token string, or null if none applies
 */
export function parseSessionCookie(
  cookieHeader: string | null,
  scheme: RequestScheme,
): string | null {
  const { host, plain } = scanSessionCookies(cookieHeader)
  if (scheme === 'https') return host[0] ?? null
  return plain.length === 1 ? plain[0] : null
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
 * Read-only: a plain cookie it ignores is neither cleared nor ended. A server
 * function uses `authenticateRequest`; a raw route (attachments, /authorize)
 * has no response headers to settle on and only reads.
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
 * The scheme a request's host is served over.
 *   1. The deployment: a hostname listed with an https origin in CLIENT_URL /
 *      APP_BASE_URL is https, one listed only with http origins is http. Nothing
 *      the request carries overrides this, so a request with no Origin (a page
 *      load, a GET, an attachment, /authorize, a socket handshake) reads the
 *      same cookie as a POST.
 *   2. A host the deployment does not list: https only when the request proves
 *      it, by an https `Origin` (a browser sends it and page script cannot
 *      forge it) or the `x-forwarded-proto` entry the outermost trusted proxy
 *      wrote (only when TRUST_PROXY names a trusted hop); otherwise http.
 * `request.url` is not consulted: the adapter builds it from any
 * `x-forwarded-proto` and the app never terminates TLS itself.
 */
export function requestSchemeOf(
  host: string | null | undefined,
  origin: string | null | undefined,
  forwardedProto: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): RequestScheme {
  const configured = configuredHostScheme(host, env)
  if (configured) return configured
  if (originScheme(origin) === 'https') return 'https'
  const proto = trustedForwardedEntry(
    forwardedProto,
    env.TRUST_PROXY,
  )?.toLowerCase()
  return proto === 'https' ? 'https' : 'http'
}

/** `requestSchemeOf` for a Request. */
export function requestScheme(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): RequestScheme {
  return requestSchemeOf(
    request.headers.get('host'),
    request.headers.get('origin'),
    request.headers.get('x-forwarded-proto'),
    env,
  )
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
  env: NodeJS.ProcessEnv = process.env,
): string {
  const maxAge = rememberMe ? 30 * 24 * 60 * 60 : 24 * 60 * 60
  const secure = requestScheme(request, env) === 'https'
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
export function buildClearCookieHeaders(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Array<string> {
  const secure = requestScheme(request, env) === 'https'
  return [
    formatCookie(HOST_COOKIE, '', 0, true),
    formatCookie(PLAIN_COOKIE, '', 0, secure),
  ]
}

/**
 * True when a plain-http request carries two or more plain `session_token`
 * cookies. One was planted by a sibling subdomain (or the user has two logins
 * from different paths), the request is unauthenticated, and only the user can
 * clear them: the app cannot address a cookie with an unknown Domain or Path,
 * so a clear it sent would remove the user's own cookie and leave the planted
 * one in charge.
 */
export function hasConflictingSessionCookies(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (requestScheme(request, env) !== 'http') return false
  return scanSessionCookies(request.headers.get('cookie')).plain.length > 1
}

/**
 * What to do about plain `session_token` cookies a request carries that it must
 * not trust, or null when there is nothing to do.
 *   https: every plain cookie is untrusted. It is cleared, and its session is
 *     ended: the token travelled (or could have travelled) over plain http, or
 *     was planted. Ending it also stops a planted token (the attacker's own
 *     session) from outliving the clear.
 *   http: nothing, see `hasConflictingSessionCookies`.
 * Only a request the deployment allows acts: a foreign Origin (a page on a
 * sibling site that makes the browser call this server) must not be able to
 * end or clear the user's cookies.
 */
export function untrustedCookiePlan(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): { clear: Array<string>; endTokens: Array<string> } | null {
  const { plain } = scanSessionCookies(request.headers.get('cookie'))
  if (plain.length === 0) return null
  if (requestScheme(request, env) !== 'https') return null
  const host = request.headers.get('host') ?? undefined
  const origin = request.headers.get('origin') ?? undefined
  if (!isOriginAllowed(origin ?? `https://${host}`, host, env)) return null
  return {
    clear: [formatCookie(PLAIN_COOKIE, '', 0, true)],
    endTokens: [...new Set(plain)].slice(0, MAX_ENDED_PER_REQUEST),
  }
}

/** Add Set-Cookie values to the response of the running server function. */
export async function appendSetCookies(values: Array<string>): Promise<void> {
  const { getResponseHeaders } = await import('@tanstack/react-start/server')
  const headers = getResponseHeaders() as unknown as Headers
  for (const value of values) headers.append('Set-Cookie', value)
}

/** The error `settleSessionCookies` throws when a session could not be ended. */
export const SETTLE_FAILED = 'SESSION_COOKIE_SETTLE_FAILED'

/**
 * Call at the start of every handler that reads the session cookie: apply
 * `untrustedCookiePlan` to the response of the running server function. Every
 * session is ended first and the clear goes out only when all of them ended.
 * When one cannot be ended the cookie is kept (it is not honoured either way,
 * so the next request tries again) and `SETTLE_FAILED` is thrown, so the
 * failure is seen instead of a token that outlives its clear.
 */
export async function settleSessionCookies(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const plan = untrustedCookiePlan(request, env)
  if (!plan) return
  // logout.ts imports this module and the socket guard (which imports the
  // handshake, which imports this module), so it is loaded when needed.
  const { endSessionByToken } = await import('./logout')
  let failed = false
  for (const token of plan.endTokens) {
    try {
      await endSessionByToken(token)
    } catch (error) {
      console.error(
        '[auth] Could not end a session sent in a plain cookie:',
        error,
      )
      failed = true
    }
  }
  if (failed) throw new Error(SETTLE_FAILED)
  await appendSetCookies(plan.clear)
}

/**
 * Settle the request's untrusted cookies, then read its session: what every
 * server function that authenticates a request calls.
 */
export async function authenticateRequest(
  request: Request,
): Promise<{ user: AuthUser; session: AuthSession } | null> {
  await settleSessionCookies(request)
  return getSessionFromCookie(request)
}

/**
 * Sign a user in on the running server function's response: create the
 * session and set its cookie. The caller settles the request's untrusted
 * cookies first, before it writes anything.
 */
export async function issueSessionCookie(
  request: Request,
  userId: string,
  rememberMe: boolean,
): Promise<void> {
  const { token } = await createUserSession(userId, rememberMe)
  await appendSetCookies([buildSetCookieHeader(token, rememberMe, request)])
}
