// src/lib/auth/cookies.ts
// Cookie utilities for session management
//
// `Secure` is decided PER REQUEST (see `isSecureRequest`): a cookie set over
// https is Secure and named `__Host-session_token`; one set over plain HTTP
// (LAN, localhost) keeps the name `session_token` and no Secure flag, because
// a Secure cookie would never be sent back. Readers accept both names.

import { validateSessionToken } from './session'
import type { AuthSession, AuthUser } from './session'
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

function readCookie(cookieHeader: string, name: string): string | null {
  const match = cookieHeader
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${name}=`))
  const value = match?.slice(name.length + 1)
  return value ? value : null
}

/**
 * The session token in a Cookie header and the name it came in. The `__Host-`
 * cookie wins when both are present: it cannot have been planted over http.
 */
function readSessionCookie(
  cookieHeader: string | null,
): { token: string; name: string } | null {
  if (!cookieHeader) return null
  for (const name of [HOST_COOKIE, PLAIN_COOKIE]) {
    const token = readCookie(cookieHeader, name)
    if (token) return { token, name }
  }
  return null
}

/**
 * Parse the session token from a Cookie header string (either cookie name).
 * Every reader of the session token goes through this function or parseSessionCookies.
 *
 * @param cookieHeader - Value of the Cookie request header (or null)
 * @returns Raw session token string, or null if not present
 */
export function parseSessionCookie(cookieHeader: string | null): string | null {
  return readSessionCookie(cookieHeader)?.token ?? null
}

/**
 * Every distinct session token in a Cookie header, __Host- first. Logout ends
 * all of them: a stale plain cookie left beside the __Host- one still names a
 * live session, and the response clears both cookies.
 */
export function parseSessionCookies(
  cookieHeader: string | null,
): Array<string> {
  if (!cookieHeader) return []
  const tokens = [HOST_COOKIE, PLAIN_COOKIE]
    .map((name) => readCookie(cookieHeader, name))
    .filter((token): token is string => token !== null)
  return [...new Set(tokens)]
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
  const token = parseSessionCookie(request.headers.get('cookie'))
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
function requestScheme(
  request: Request,
  env: NodeJS.ProcessEnv,
): 'https' | 'http' | null {
  const scheme = originScheme(request.headers.get('origin'))
  if (scheme) return scheme
  const proto = trustedForwardedEntry(
    request.headers.get('x-forwarded-proto'),
    env.TRUST_PROXY,
  )?.toLowerCase()
  return proto === 'https' || proto === 'http' ? proto : null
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
 * Set-Cookie header values that move a session cookie issued before the
 * `__Host-` name existed onto it, or null when there is nothing to move. Runs
 * for an authenticated request over https that arrived with the plain cookie:
 * the same token (so nobody is logged out) is re-issued as `__Host-` with
 * Secure and the remaining lifetime, and the plain cookie is cleared.
 */
export function legacyCookieUpgrade(
  request: Request,
  session: { expiresAt: Date },
  env: NodeJS.ProcessEnv = process.env,
): Array<string> | null {
  const cookieHeader = request.headers.get('cookie')
  const current = readSessionCookie(cookieHeader)
  if (!cookieHeader || !current) return null
  if (!readCookie(cookieHeader, PLAIN_COOKIE)) return null
  // Only a request that PROVES https moves the cookie: the configured origins
  // would put a Secure cookie on a plain-http LAN visit, which the browser drops.
  if (requestScheme(request, env) !== 'https') return null
  const clearPlain = formatCookie(PLAIN_COOKIE, '', 0, true)
  if (current.name === HOST_COOKIE) return [clearPlain]
  const remaining = Math.floor(
    (session.expiresAt.getTime() - Date.now()) / 1000,
  )
  return [
    formatCookie(HOST_COOKIE, current.token, Math.max(1, remaining), true),
    clearPlain,
  ]
}

/**
 * Call after a session validated: move a legacy plain cookie onto `__Host-`
 * (see `legacyCookieUpgrade`) through the response of the running server
 * function.
 */
export async function upgradeLegacySessionCookie(
  request: Request,
  session: { expiresAt: Date },
): Promise<void> {
  const headers = legacyCookieUpgrade(request, session)
  if (!headers) return
  const { setResponseHeader } = await import('@tanstack/react-start/server')
  setResponseHeader('Set-Cookie', headers)
}
