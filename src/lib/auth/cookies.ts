// src/lib/auth/cookies.ts
// Cookie utilities for session management
//
// The deployment, not the request, says which hosts exist and which scheme each
// is served over. CLIENT_URL / APP_BASE_URL list every address users open:
//   - a hostname listed with an https origin accepts only `__Host-session_token`;
//   - a hostname listed only with http origins accepts one plain `session_token`;
//   - in production any other Host (an alias, an unlisted LAN IP) accepts no
//     session cookie at all: every read is anonymous, nothing sets a cookie, and
//     sign-in and register are refused with a message naming the host and the
//     variable to set. Production refuses to boot with nothing listed.
//   - outside production an unlisted host (a dev server) is https when the
//     request proves it (an https Origin, a trusted x-forwarded-proto, or a
//     `__Host-` cookie, which a browser sends only over https) and http
//     otherwise.
// A cookie that a network attacker or a sibling subdomain can write is
// therefore never honoured on an https host, and a plain cookie is never
// promoted to the `__Host-` name. See `requestSchemeOf`.
//
// The cookie that is SET follows the same decision: over https it is
// `__Host-session_token` with Secure; otherwise `session_token` without it,
// because a browser would never send a Secure cookie back over plain http.

import { AUTH_ERROR_CODES, SESSION_COOKIE_CONFLICT_MESSAGE } from './errors'
import { createUserSession, validateSessionToken } from './session'
import type { SessionCookieConflict } from './errors'
import type { AuthSession, AuthUser } from './session'
import type { Scheme } from '@/lib/net/origins'
import {
  configuredHostScheme,
  hostnameOfHost,
  isOriginAllowed,
  isProduction,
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
 * Plain session cookies one request looks up and ends. A Cookie header can
 * carry more; the rest are not looked up (each lookup is a hash and a query,
 * and a plain cookie is never honoured on https anyway), so a request costs at
 * most this many. The clear that follows removes the user's own cookie; a
 * planted cookie with another Domain or Path is the browser's to expire.
 */
const MAX_ENDED_PER_REQUEST = 8

interface SessionCookies {
  host: Array<string>
  plain: Array<string>
}

/** The last header scanned: one request reads its Cookie header several times. */
let lastScan: { header: string; found: SessionCookies } | null = null

/** The session cookies in one Cookie header, every value, in header order. Callers only read the arrays. */
function scanSessionCookies(
  cookieHeader: string | null | undefined,
): SessionCookies {
  if (!cookieHeader) return { host: [], plain: [] }
  if (lastScan?.header === cookieHeader) return lastScan.found
  const found: SessionCookies = { host: [], plain: [] }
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
  lastScan = { header: cookieHeader, found }
  return found
}

/**
 * The session token a Cookie header carries for a request of this scheme.
 *   https: only `__Host-session_token`.
 *   http: only `session_token`, and only one of them (two means one was planted
 *     by a cookie-tossing sibling, so the request is unauthenticated).
 *   null (a host the deployment does not list): none.
 * Every reader of the session token goes through this function.
 *
 * @param cookieHeader - Value of the Cookie request header (or null)
 * @param scheme - What the request's host is served over (`requestSchemeOf`)
 * @returns Raw session token string, or null if none applies
 */
export function parseSessionCookie(
  cookieHeader: string | null | undefined,
  scheme: Scheme | null,
): string | null {
  if (!scheme) return null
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
 * function uses `authenticateRequest`; a raw route (attachments, /authorize)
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
 * Reads one request header by lower-case name: `(name) => request.headers.get(name)`,
 * or a lookup in a socket handshake's header object.
 */
export type HeaderReader = (name: string) => string | null | undefined

/**
 * True when any entry of an `x-forwarded-proto` value says https, for a request
 * with no trusted proxy hop. Only outside production, for a host the deployment
 * does not list: a tunnel in
 * front of a dev server writes it, and a visitor who has no `__Host-` cookie yet
 * must not read a plain cookie a sibling subdomain planted. A client that sends
 * it by hand only narrows its own cookie to `__Host-`.
 */
function claimsHttps(value: string | null | undefined): boolean {
  return (value ?? '')
    .split(',')
    .some((entry) => entry.trim().toLowerCase() === 'https')
}

/**
 * The scheme a request's host is served over, or null when the host may not
 * hold a session.
 *   1. The deployment: a hostname listed with an https origin in CLIENT_URL /
 *      APP_BASE_URL is https, one listed only with http origins is http. Nothing
 *      the request carries overrides this, so a request with no Origin (a page
 *      load, a GET, an attachment, /authorize, a socket handshake) reads the
 *      same cookie as a POST.
 *   2. Production, any other host: null. Every reader is anonymous and nothing
 *      sets a cookie there; production refuses to boot with nothing listed
 *      (`assertDeploymentOrigins`), so an operator who opens a new address lists
 *      it.
 *   3. Outside production, any other host (dev server): https when the request
 *      proves it, else http. Proof is an https `Origin` (a browser sends it
 *      and page script cannot forge it), the `x-forwarded-proto` entry the
 *      outermost trusted proxy wrote (only when TRUST_PROXY names a trusted
 *      hop), any `x-forwarded-proto` entry that says https (an https tunnel
 *      in front of the dev server; listing the tunnel's origin in CLIENT_URL
 *      is the stronger rule), or a `__Host-session_token` cookie (a browser stores it only from
 *      a secure origin, and a network attacker or sibling cannot plant it).
 * `request.url` is not consulted: the adapter builds it from any
 * `x-forwarded-proto` and the app never terminates TLS itself.
 */
export function requestSchemeOf(
  header: HeaderReader,
  env: NodeJS.ProcessEnv = process.env,
): Scheme | null {
  const configured = configuredHostScheme(header('host'), env)
  if (configured) return configured
  if (isProduction(env)) return null
  if (originScheme(header('origin')) === 'https') return 'https'
  const proto = trustedForwardedEntry(
    header('x-forwarded-proto'),
    env.TRUST_PROXY,
  )?.toLowerCase()
  if (proto === 'https') return 'https'
  if (proto === undefined && claimsHttps(header('x-forwarded-proto'))) {
    return 'https'
  }
  return scanSessionCookies(header('cookie')).host.length > 0 ? 'https' : 'http'
}

/** `requestSchemeOf` for a Request. */
export function requestScheme(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Scheme | null {
  return requestSchemeOf((name) => request.headers.get(name), env)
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
 * with Secure, otherwise `session_token` without it. Throws for a host that may
 * not hold a session: the sign-in guard refuses such a request first.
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
  const scheme = requestScheme(request, env)
  if (!scheme) {
    throw new Error(
      `No session cookie is set for host ${request.headers.get('host') ?? 'none'}: it is not listed in APP_BASE_URL / CLIENT_URL`,
    )
  }
  const maxAge = rememberMe ? 30 * 24 * 60 * 60 : 24 * 60 * 60
  const secure = scheme === 'https'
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
 * The value sign-in and register return, before they write anything, when the
 * request carries two plain session cookies: a session issued now would sit
 * beside the plant, the next request would be unauthenticated again, and each
 * attempt would leave a live session row. The answer also carries the clears
 * of `untrustedCookiePlan`. Null when there is no conflict.
 */
export async function refuseConflictingSessionCookies(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SessionCookieConflict | null> {
  if (!hasConflictingSessionCookies(request, env)) return null
  // Ask the browser to drop the extra cookies (see `untrustedCookiePlan`), so the next attempt works.
  await settleSessionCookies(request, { env })
  return {
    success: false,
    error: AUTH_ERROR_CODES.SESSION_COOKIE_CONFLICT,
    message: SESSION_COOKIE_CONFLICT_MESSAGE,
  }
}

/** The domains a cookie planted for this host can carry: the host and each parent with a dot, nothing for an IP. */
function plantableDomains(host: string | null): Array<string> {
  const hostname = hostnameOfHost(host)
  if (!hostname || hostname.includes(':') || /^[\d.]+$/.test(hostname))
    return []
  const labels = hostname.split('.')
  const domains: Array<string> = []
  for (let i = 0; i < labels.length - 1 && domains.length < 6; i++) {
    domains.push(labels.slice(i).join('.'))
  }
  return domains
}

/** Every Path a cookie sent with this request can have: `/` and each prefix of the URL path. */
function sentPaths(request: Request): Array<string> {
  let pathname = '/'
  try {
    pathname = new URL(request.url).pathname
  } catch {
    // keep '/'
  }
  const paths = ['/']
  let prefix = ''
  for (const segment of pathname.split('/').filter(Boolean).slice(0, 4)) {
    prefix += `/${segment}`
    // A Path may end in a slash and still match: both spellings are separate cookies.
    paths.push(prefix, `/${prefix.slice(1)}/`)
  }
  return paths
}

/**
 * The Set-Cookie values that ask a browser to drop a plain ``session_token`` that
 * a sibling subdomain (``Domain=``) or a page-scoped plant (``Path=``) put beside
 * the user's own. The server cannot tell which cookie is which, but a cookie the
 * browser sent with this request has a Domain that is the host or one of its
 * parents and a Path that is a prefix of the request path, so every such
 * combination (up to four path segments, with and without a trailing slash) is cleared except the host-only ``Path=/`` cookie the app itself
 * sets. A plant that is itself host-only on ``/`` replaced the user's cookie, so
 * there are no two cookies then.
 */
function conflictClears(request: Request): Array<string> {
  const clears: Array<string> = []
  for (const domain of [
    null,
    ...plantableDomains(request.headers.get('host')),
  ]) {
    for (const path of sentPaths(request)) {
      if (domain === null && path === '/') continue
      clears.push(
        `${PLAIN_COOKIE}=; HttpOnly; SameSite=Lax; Path=${path}; Max-Age=0${domain ? `; Domain=${domain}` : ''}`,
      )
    }
  }
  return clears
}

/**
 * What to do about plain `session_token` cookies a request carries that it must
 * not trust, or null when there is nothing to do.
 *   https: every plain cookie is untrusted. Its session is ended, and the
 *     cookie cleared once a session was: the token travelled (or could have
 *     travelled) over plain http, or was planted. Ending it also stops a
 *     planted token (the attacker's own session) from outliving the clear.
 *   http with two or more plain cookies (`hasConflictingSessionCookies`): no
 *     session is ended, since the app cannot tell the user's from the plant;
 *     the clears of `conflictClears` go out on every such request (`always`),
 *     which removes a plant that only a script on a sibling page can put back.
 *   http with one cookie, or a host that may not hold a session: nothing.
 * Only a request the deployment allows acts: a foreign Origin (a page on a
 * sibling site that makes the browser call this server) must not be able to
 * end or clear the user's cookies.
 */
export function untrustedCookiePlan(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): { clear: Array<string>; endTokens: Array<string>; always: boolean } | null {
  const { plain } = scanSessionCookies(request.headers.get('cookie'))
  if (plain.length === 0) return null
  const scheme = requestScheme(request, env)
  if (scheme === null) return null
  const host = request.headers.get('host') ?? undefined
  const origin = request.headers.get('origin') ?? undefined
  if (!isOriginAllowed(origin ?? `${scheme}://${host}`, host, env)) return null
  if (scheme === 'http') {
    return plain.length > 1
      ? { clear: conflictClears(request), endTokens: [], always: true }
      : null
  }
  return {
    clear: [formatCookie(PLAIN_COOKIE, '', 0, true)],
    endTokens: [...new Set(plain)].slice(0, MAX_ENDED_PER_REQUEST),
    always: false,
  }
}
/** Add Set-Cookie values to the response of the running server function. */
export async function appendSetCookies(values: Array<string>): Promise<void> {
  const { getResponseHeaders } = await import('@tanstack/react-start/server')
  const headers = getResponseHeaders() as unknown as Headers
  for (const value of values) headers.append('Set-Cookie', value)
}

/** The error `settleSessionCookies` throws, in strict mode, when a session could not be ended. */
export const SETTLE_FAILED = 'SESSION_COOKIE_SETTLE_FAILED'

/**
 * Call at the start of every handler that reads the session cookie: apply
 * `untrustedCookiePlan` to the response of the running server function. Each
 * session a plain cookie names is ended; the clear goes out only when at least
 * one was live and every one that was live ended, so a plant the app cannot
 * remove (a sibling's Domain cookie) costs lookups, not a Set-Cookie and a
 * delete, on the requests after the first.
 *
 * When a session cannot be ended the cookie is kept (the next request tries
 * again). A read path logs and goes on: the plain cookie is not honoured either
 * way, so the user's `__Host-` session still works. With `strict` (sign-in and
 * register, which must not issue a cookie beside a live plain session) it throws
 * `SETTLE_FAILED`.
 */
export async function settleSessionCookies(
  request: Request,
  options: {
    strict?: boolean
    env?: NodeJS.ProcessEnv
  } = {},
): Promise<void> {
  const plan = untrustedCookiePlan(request, options.env)
  if (!plan) return
  // Avoids a logout <-> cookies <-> socket-guard import cycle.
  const { endSessionByToken } = await import('./logout')
  let failed = false
  let ended = false
  for (const token of plan.endTokens) {
    try {
      if (await endSessionByToken(token)) ended = true
    } catch (error) {
      console.error(
        '[auth] Could not end a session sent in a plain cookie:',
        error,
      )
      failed = true
    }
  }
  if (failed) {
    if (options.strict) throw new Error(SETTLE_FAILED)
    return
  }
  if (ended || plan.always) await appendSetCookies(plan.clear)
}

/**
 * Settle the request's untrusted cookies, then read its session: what every
 * server function that authenticates a request calls.
 */
export async function authenticateRequest(
  request: Request,
): Promise<{ user: AuthUser; session: AuthSession } | null> {
  await settleSessionCookies(request)
  const token = parseSessionCookie(
    request.headers.get('cookie'),
    requestScheme(request),
  )
  return token ? validateSessionToken(token) : null
}

/**
 * Who the request is: the user, `{ conflict: true }` when the browser's own
 * cookies are the reason nobody is signed in, or null.
 */
export async function currentUserState(
  request: Request,
): Promise<{ user: AuthUser } | { conflict: true } | null> {
  const authResult = await authenticateRequest(request)
  if (authResult) return { user: authResult.user }
  return hasConflictingSessionCookies(request) ? { conflict: true } : null
}

/**
 * Sign a user in on the running server function's response: create the
 * session and set its cookie. The caller settles the request's untrusted
 * cookies first, before it writes anything. The session row is removed again
 * when the cookie cannot be written, so a failed sign-in leaves no live session.
 */
export async function issueSessionCookie(
  request: Request,
  userId: string,
  rememberMe: boolean,
): Promise<void> {
  const { token } = await createUserSession(userId, rememberMe)
  try {
    await appendSetCookies([buildSetCookieHeader(token, rememberMe, request)])
  } catch (error) {
    const { endSessionByToken } = await import('./logout')
    await endSessionByToken(token).catch((cleanupError: unknown) => {
      console.error(
        '[auth] Could not end a session whose cookie could not be written:',
        cleanupError,
      )
    })
    throw error
  }
}
