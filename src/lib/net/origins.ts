// src/lib/net/origins.ts
// Origin parsing and the origin allowlist, shared by the Socket.IO guard
// (auth/socket-guard.ts), the cookie decisions (auth/cookies.ts) and the
// login/register/logout Origin check (auth/origin-guard.ts). A leaf module: it
// imports nothing from the app.

import { trustedForwardedEntry } from './proxy'

/** The origin (`scheme://host[:port]`) of a URL string, or null. */
export function toOrigin(value: string): string | null {
  try {
    return new URL(value.trim()).origin
  } catch {
    return null
  }
}

/**
 * Scheme of an Origin header value; null for a missing value, the literal
 * `null` a browser sends from an opaque origin, or anything unparseable.
 */
export function originScheme(
  value: string | null | undefined,
): 'https' | 'http' | null {
  const origin = value ? toOrigin(value) : null
  if (origin?.startsWith('https://')) return 'https'
  if (origin?.startsWith('http://')) return 'http'
  return null
}

/**
 * Origins named by configuration: CLIENT_URL (a comma list is allowed) and
 * APP_BASE_URL, the public address the app already advertises.
 */
export function configuredOrigins(
  env: NodeJS.ProcessEnv = process.env,
): Set<string> {
  const origins = new Set<string>()
  const raw = [...(env.CLIENT_URL ?? '').split(','), env.APP_BASE_URL ?? '']
  for (const entry of raw) {
    if (!entry.trim()) continue
    const origin = toOrigin(entry)
    if (origin) origins.add(origin)
  }
  return origins
}

const PRIVATE_HOST =
  /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/i

/**
 * Development origins: any port on localhost or a private LAN address. Only
 * honoured when NODE_ENV is not "production", so a developer can open the dev
 * server from another machine on the LAN, and a production deployment never
 * trusts a LAN origin it did not configure.
 */
export function isDevOrigin(origin: string): boolean {
  try {
    return PRIVATE_HOST.test(new URL(origin).hostname)
  } catch {
    return false
  }
}

/**
 * True when a browser at `origin` may use the socket. A missing Origin
 * (a non-browser client such as the MCP server) is allowed: browsers always
 * send Origin on a cross-site socket request, and the handshake still needs a
 * session cookie or a collab JWT. The request's own Host counts as same-origin
 * so a deployment without CLIENT_URL works from its public address.
 */
export function isOriginAllowed(
  origin: string | undefined,
  host: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!origin) return true
  const normalized = toOrigin(origin)
  if (!normalized) return false
  if (configuredOrigins(env).has(normalized)) return true
  if (env.NODE_ENV !== 'production' && isDevOrigin(normalized)) return true
  if (host) {
    try {
      return new URL(normalized).host.toLowerCase() === host.toLowerCase()
    } catch {
      return false
    }
  }
  return false
}

/**
 * `isOriginAllowed` for an HTTP request: the Origin header against the
 * allowlist, with the request's Host and, when TRUST_PROXY names a trusted hop,
 * the X-Forwarded-Host the proxy wrote as the same-origin hosts (a proxy that
 * rewrites Host leaves the public name in X-Forwarded-Host).
 */
export function isRequestOriginAllowed(
  headers: Headers,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const origin = headers.get('origin') ?? undefined
  if (isOriginAllowed(origin, headers.get('host') ?? undefined, env)) {
    return true
  }
  const forwarded = trustedForwardedEntry(
    headers.get('x-forwarded-host'),
    env.TRUST_PROXY,
  )
  return forwarded !== null && isOriginAllowed(origin, forwarded, env)
}
