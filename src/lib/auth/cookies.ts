// src/lib/auth/cookies.ts
// Cookie utilities for session management
//
// The `Secure` flag is set when the app is reached over HTTPS (see
// `isSecureDeployment`) and left off for plain-HTTP LAN and localhost use,
// where a Secure cookie would never be sent back.

import { configuredOrigins } from './socket-guard'
import { validateSessionToken } from './session'
import type { AuthSession, AuthUser } from './session'
import { parseTrustedHops } from '@/lib/rate-limit'

const COOKIE_NAME = 'session_token'

/**
 * Parse the session token from a Cookie header string.
 *
 * @param cookieHeader - Value of the Cookie request header (or null)
 * @returns Raw session token string, or null if not present
 */
export function parseSessionCookie(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null
  const match = cookieHeader
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${COOKIE_NAME}=`))
  if (!match) return null
  return match.slice(COOKIE_NAME.length + 1)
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
  const cookieHeader = request.headers.get('cookie')
  const token = parseSessionCookie(cookieHeader)
  if (!token) return null
  return validateSessionToken(token)
}

/**
 * True when the browser reached the app over HTTPS: every configured public
 * origin (APP_BASE_URL, CLIENT_URL) is https, or the request itself was https.
 * `x-forwarded-proto` counts only when TRUST_PROXY names a trusted hop, and
 * then only its last entry, the one the nearest trusted proxy wrote.
 */
export function isSecureDeployment(
  request?: Request,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const origins = [...configuredOrigins(env)]
  if (origins.length > 0 && origins.every((o) => o.startsWith('https://'))) {
    return true
  }
  if (!request) return false
  try {
    if (new URL(request.url).protocol === 'https:') return true
  } catch {
    // an unparseable request URL carries no protocol
  }
  if (parseTrustedHops(env.TRUST_PROXY) === 0) return false
  const protos = (request.headers.get('x-forwarded-proto') ?? '')
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean)
  return protos[protos.length - 1] === 'https'
}

const secureAttribute = (request?: Request): string =>
  isSecureDeployment(request) ? '; Secure' : ''

/**
 * Build a Set-Cookie header value for the session token.
 * HttpOnly and SameSite=Lax are always set; Secure follows `isSecureDeployment`.
 *
 * @param token - Raw session token
 * @param rememberMe - true = 30-day Max-Age; false = 24-hour Max-Age
 * @param request - The request being answered, for the https check
 * @returns Set-Cookie header value string
 */
export function buildSetCookieHeader(
  token: string,
  rememberMe: boolean,
  request?: Request,
): string {
  const maxAge = rememberMe ? 30 * 24 * 60 * 60 : 24 * 60 * 60
  return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secureAttribute(request)}`
}

/**
 * Build a Set-Cookie header value that clears the session cookie.
 *
 * @returns Set-Cookie header value string with Max-Age=0
 */
export function buildClearCookieHeader(request?: Request): string {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureAttribute(request)}`
}
