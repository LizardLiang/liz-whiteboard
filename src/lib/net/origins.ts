// src/lib/net/origins.ts
// Origin parsing and the origin allowlist, shared by the Socket.IO guard
// (auth/socket-guard.ts), the cookie decisions (auth/cookies.ts) and the
// login/register/logout Origin check (auth/origin-guard.ts). A leaf module: it
// imports nothing from the app.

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

/** The last answer of configuredOrigins, reused while the variables are unchanged. */
let originsMemo: { key: string; origins: ReadonlySet<string> } | null = null

/**
 * Origins named by configuration: CLIENT_URL (a comma list is allowed) and
 * APP_BASE_URL, the public address the app already advertises.
 */
export function configuredOrigins(
  env: NodeJS.ProcessEnv = process.env,
): ReadonlySet<string> {
  const key = `${env.CLIENT_URL ?? ''}\n${env.APP_BASE_URL ?? ''}`
  if (originsMemo?.key === key) return originsMemo.origins
  const origins = new Set<string>()
  for (const entry of [
    ...(env.CLIENT_URL ?? '').split(','),
    env.APP_BASE_URL ?? '',
  ]) {
    if (!entry.trim()) continue
    const origin = toOrigin(entry)
    if (origin) origins.add(origin)
  }
  originsMemo = { key, origins }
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

/** Hosts (`host[:port]`, lower case) of the configured origins. */
function configuredHosts(env: NodeJS.ProcessEnv): Set<string> {
  return new Set([...configuredOrigins(env)].map((o) => new URL(o).host))
}

/**
 * True when `normalized` (an origin, already parsed by `toOrigin`) is one the
 * deployment names: a configured origin, or outside production a localhost or
 * LAN address. The one rule behind the login Origin check, the socket
 * handshake and the CORS reflection.
 */
export function isAllowedOriginName(
  normalized: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (configuredOrigins(env).has(normalized)) return true
  return env.NODE_ENV !== 'production' && isDevOrigin(normalized)
}

/**
 * True when a browser at `origin` may call this server. A missing Origin (a
 * non-browser client such as the MCP server) is allowed: browsers always send
 * Origin on a cross-site request, and the socket handshake still needs a
 * session cookie or a collab JWT.
 *
 * An origin that is not named by configuration passes only as same-origin with
 * the request's own Host. In production with configured origins the Host must
 * itself be a configured host: otherwise a DNS-rebinding page, whose Origin and
 * Host both carry the attacker's name, would count as same-origin. With
 * nothing configured (or outside production) the Host match stands, so a
 * deployment without CLIENT_URL still works from its public address.
 */
export function isOriginAllowed(
  origin: string | undefined,
  host: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!origin) return true
  const normalized = toOrigin(origin)
  if (!normalized) return false
  if (isAllowedOriginName(normalized, env)) return true
  if (!host) return false
  const originHost = new URL(normalized).host.toLowerCase()
  const requestHost = host.toLowerCase()
  if (originHost !== requestHost) return false
  const mustBeConfigured =
    env.NODE_ENV === 'production' && configuredOrigins(env).size > 0
  return !mustBeConfigured || configuredHosts(env).has(requestHost)
}
