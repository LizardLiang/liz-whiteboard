// src/lib/auth/cookies.ts
// Cookie utilities for session management
//
// The deployment, not the request, says which hosts exist and which scheme each
// is served over. CLIENT_URL / APP_BASE_URL list every address users open:
//   - a hostname listed with an https origin accepts only `__Host-session_token`;
//   - a hostname listed only with http origins accepts one plain `session_token`;
//   - in production any other Host (an alias, an unlisted LAN IP) accepts no
//     session cookie at all: every read is anonymous, nothing sets a cookie, and
//     login, sign-up and password reset are refused with a message naming the host and the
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
import { newSessionSecret, validateSessionToken } from './session'
import type { SessionCookieConflict } from './errors'
import type { AuthSession, AuthUser } from './session'
import type { Scheme } from '@/lib/net/origins'
import {
  configuredHostScheme,
  isOriginAllowed,
  isProduction,
  originScheme,
} from '@/lib/net/origins'
import { requestPeer, trustedForwardedProto } from '@/lib/net/proxy'
import { insertAuthSessionIfPassword } from '@/data/session'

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
  host: ReadonlyArray<string>
  plain: ReadonlyArray<string>
}

/** The last header scanned: one request reads its Cookie header several times. */
let lastScan: { header: string; found: SessionCookies } | null = null

/** The session cookies in one Cookie header, every value, in header order. The arrays are frozen: the result is shared by every call that sees the same header. */
function scanSessionCookies(
  cookieHeader: string | null | undefined,
): SessionCookies {
  if (!cookieHeader) return { host: [], plain: [] }
  if (lastScan?.header === cookieHeader) return lastScan.found
  const host: Array<string> = []
  const plain: Array<string> = []
  for (const part of cookieHeader.split(';')) {
    const entry = part.trim()
    if (entry.startsWith(`${HOST_COOKIE}=`)) {
      const value = entry.slice(HOST_COOKIE.length + 1)
      if (value) host.push(value)
    } else if (entry.startsWith(`${PLAIN_COOKIE}=`)) {
      const value = entry.slice(PLAIN_COOKIE.length + 1)
      if (value) plain.push(value)
    }
  }
  const found: SessionCookies = {
    host: Object.freeze(host),
    plain: Object.freeze(plain),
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
 * that did not come from a trusted proxy. Only outside production, for a host the deployment
 * does not list: a tunnel in front of a dev server writes it, and a visitor who
 * has no `__Host-` cookie yet must not read a plain cookie a sibling subdomain
 * planted. A client that sends it by hand only narrows its own cookie to
 * `__Host-`.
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
 *      trusted proxy wrote (only when the TCP peer is listed in
 *      TRUSTED_PROXY_IPS), any `x-forwarded-proto` entry that says https (an https tunnel
 *      in front of the dev server; listing the tunnel's origin in CLIENT_URL
 *      is the stronger rule), or a `__Host-session_token` cookie (a browser
 *      stores it only from a secure origin, and a network attacker or sibling
 *      cannot plant it).
 * `request.url` is not consulted: the adapter builds it from any
 * `x-forwarded-proto` and the app never terminates TLS itself.
 */
export function requestSchemeOf(
  header: HeaderReader,
  env: NodeJS.ProcessEnv = process.env,
  peer: string | null = null,
): Scheme | null {
  const configured = configuredHostScheme(header('host'), env)
  if (configured) return configured
  if (isProduction(env)) return null
  if (originScheme(header('origin')) === 'https') return 'https'
  const proto = trustedForwardedProto(
    header('x-forwarded-proto'),
    peer,
    env.TRUSTED_PROXY_IPS,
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
  return requestSchemeOf(
    (name) => request.headers.get(name),
    env,
    requestPeer(request),
  )
}

/** The only cookie names the app sends. */
const SET_COOKIE_NAMES: ReadonlyArray<string> = [PLAIN_COOKIE, HOST_COOKIE]
/** Longest attribute value (and cookie value) in bytes; browsers drop an attribute over 1024. */
const MAX_COOKIE_ATTRIBUTE_BYTES = 1024

/** A Set-Cookie header value built by `serializeSetCookie` and nothing else. */
export type SetCookieValue = string & { readonly __setCookie: true }

/** True when every character is printable ASCII with no `;`, `,` or space. */
function isSafeCookieText(text: string): boolean {
  if (text.length > MAX_COOKIE_ATTRIBUTE_BYTES) return false
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 0x20 || code >= 0x7f || code === 0x3b || code === 0x2c) {
      return false
    }
  }
  return true
}

/**
 * The one place a Set-Cookie header value is built. The name comes from a
 * fixed list and the Path is always /. The value is checked: anything with a
 * `;`, `,`, control character, whitespace, non-ASCII character or more than
 * 1024 bytes throws. Nothing a request carries is ever a name, and a
 * request-derived value that reached here could not add or override an
 * attribute.
 */
export function serializeSetCookie(cookie: {
  name: string
  value: string
  maxAge: number
  secure: boolean
}): SetCookieValue {
  if (!SET_COOKIE_NAMES.includes(cookie.name)) {
    throw new Error(`Set-Cookie refused: name ${JSON.stringify(cookie.name)}`)
  }
  if (!isSafeCookieText(cookie.value)) {
    throw new Error('Set-Cookie refused: unsafe cookie value')
  }
  if (!Number.isSafeInteger(cookie.maxAge) || cookie.maxAge < 0) {
    throw new Error('Set-Cookie refused: Max-Age is not a non-negative integer')
  }
  return `${cookie.name}=${cookie.value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${cookie.maxAge}${cookie.secure ? '; Secure' : ''}` as SetCookieValue
}

/** The Set-Cookie value that expires the session cookie called `name`. */
function clearSessionCookie(name: string, secure: boolean): SetCookieValue {
  return serializeSetCookie({ name, value: '', maxAge: 0, secure })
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
): SetCookieValue {
  const scheme = requestScheme(request, env)
  if (!scheme) {
    throw new Error(
      `No session cookie is set for host ${request.headers.get('host') ?? 'none'}: it is not listed in APP_BASE_URL / CLIENT_URL`,
    )
  }
  const maxAge = rememberMe ? 30 * 24 * 60 * 60 : 24 * 60 * 60
  const secure = scheme === 'https'
  return serializeSetCookie({
    name: secure ? HOST_COOKIE : PLAIN_COOKIE,
    value: token,
    maxAge,
    secure,
  })
}

/**
 * Build the Set-Cookie header values that clear the session cookie under both
 * names. A browser drops the `__Host-` clear when the request was plain http,
 * and it never sends that cookie over http in the first place.
 */
export function buildClearCookieHeaders(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): Array<SetCookieValue> {
  const secure = requestScheme(request, env) === 'https'
  return [
    clearSessionCookie(HOST_COOKIE, true),
    clearSessionCookie(PLAIN_COOKIE, secure),
  ]
}

/**
 * True when a plain-http request carries two or more plain `session_token`
 * cookies. One was planted by a sibling subdomain (or the user has two logins
 * from different paths), the request is unauthenticated, and nothing is sent
 * back to clear them: the app cannot tell which cookie is the user's, and a
 * clear built from the request could delete the wrong one. The user clears
 * the cookies, or opens the app over https or on a hostname no untrusted
 * host shares.
 */
export function hasConflictingSessionCookies(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (requestScheme(request, env) !== 'http') return false
  return scanSessionCookies(request.headers.get('cookie')).plain.length > 1
}

/**
 * The value login, sign-up completion and password reset return, before they
 * write anything, when the
 * request carries two plain session cookies: a session issued now would sit
 * beside the plant, the next request would be unauthenticated again, and each
 * attempt would leave a live session row. It writes no cookie. Null when there
 * is no conflict.
 */
export function refuseConflictingSessionCookies(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): SessionCookieConflict | null {
  if (!hasConflictingSessionCookies(request, env)) return null
  return {
    success: false,
    error: AUTH_ERROR_CODES.SESSION_COOKIE_CONFLICT,
    message: SESSION_COOKIE_CONFLICT_MESSAGE,
  }
}

/**
 * What to do about plain `session_token` cookies a request carries that it must
 * not trust, or null when there is nothing to do.
 *   https: every plain cookie is untrusted. Its session is ended, and the
 *     cookie cleared once a session was: the token travelled (or could have
 *     travelled) over plain http, or was planted. Ending it also stops a
 *     planted token (the attacker's own session) from outliving the clear.
 *   http (one cookie, or two that conflict), or a host that may not hold a
 *     session: nothing. Two cookies end no session and send no clear, since the
 *     app cannot tell the user's from the plant (`hasConflictingSessionCookies`).
 * Only a request the deployment allows acts: a foreign Origin (a page on a
 * sibling site that makes the browser call this server) must not be able to
 * end or clear the user's cookies.
 */
export function untrustedCookiePlan(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): { clear: Array<SetCookieValue>; endTokens: Array<string> } | null {
  const { plain } = scanSessionCookies(request.headers.get('cookie'))
  if (plain.length === 0) return null
  const scheme = requestScheme(request, env)
  if (scheme !== 'https') return null
  const host = request.headers.get('host') ?? undefined
  const origin = request.headers.get('origin') ?? undefined
  if (!isOriginAllowed(origin ?? `${scheme}://${host}`, host, env)) return null
  return {
    clear: [clearSessionCookie(PLAIN_COOKIE, true)],
    endTokens: [...new Set(plain)].slice(0, MAX_ENDED_PER_REQUEST),
  }
}

/** Add Set-Cookie values to the response of the running server function. */
export async function appendSetCookies(
  values: Array<SetCookieValue>,
): Promise<void> {
  const { appendResponseHeader } = await import('@tanstack/react-start/server')
  for (const value of values) appendResponseHeader('Set-Cookie', value)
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
  if (ended) await appendSetCookies(plan.clear)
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
 * Put the cookie of an already stored session on the running server function's
 * response. The session row is removed again when the cookie cannot be written,
 * so a failed sign-in leaves no live session. The caller settles the request's
 * untrusted cookies first, before it writes anything.
 */
export async function writeSessionCookie(
  request: Request,
  token: string,
  rememberMe: boolean,
): Promise<void> {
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

/**
 * Sign a user in on the running server function's response: create the
 * session and set its cookie (see writeSessionCookie). `passwordHash` is the
 * hash the password was compared with; false, and no session, when the account
 * has another one by now.
 */
export async function issueSessionCookie(
  request: Request,
  userId: string,
  passwordHash: string,
  rememberMe: boolean,
): Promise<boolean> {
  const { token, tokenHash, expiresAt } = newSessionSecret(rememberMe)
  if (
    !insertAuthSessionIfPassword(
      { tokenHash, userId, expiresAt },
      passwordHash,
    )
  ) {
    return false
  }
  await writeSessionCookie(request, token, rememberMe)
  return true
}
