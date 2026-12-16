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
    // A non-hierarchical entry ("mailto:x", "localhost:3000") has the opaque origin "null".
    if (origin && origin !== 'null') origins.add(origin)
  }
  originsMemo = { key, origins }
  return origins
}

/**
 * The hostname (lower case, no port) of a `Host` header value, or null when the
 * value is missing or is not a bare `host[:port]`.
 */
export function hostnameOfHost(host: string | null | undefined): string | null {
  if (!host) return null
  try {
    const url = new URL(`http://${host}`)
    const bare =
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash
    return bare ? url.hostname : null
  } catch {
    return null
  }
}

type HostSchemes = ReadonlyMap<string, ReadonlySet<'http' | 'https'>>

let schemesMemo: { key: string; schemes: HostSchemes } | null = null

/** Schemes the configured origins use, per hostname (cookies ignore ports). */
function configuredHostSchemes(env: NodeJS.ProcessEnv): HostSchemes {
  const key = `${env.CLIENT_URL ?? ''}\n${env.APP_BASE_URL ?? ''}`
  if (schemesMemo?.key === key) return schemesMemo.schemes
  const schemes = new Map<string, Set<'http' | 'https'>>()
  for (const origin of configuredOrigins(env)) {
    const url = new URL(origin)
    const scheme =
      url.protocol === 'https:'
        ? 'https'
        : url.protocol === 'http:'
          ? 'http'
          : null
    if (!scheme) continue
    const seen = schemes.get(url.hostname) ?? new Set<'http' | 'https'>()
    seen.add(scheme)
    schemes.set(url.hostname, seen)
  }
  schemesMemo = { key, schemes }
  return schemes
}

/**
 * The scheme the deployment says a request's `Host` is served over: `https`
 * when the hostname appears in a configured https origin, `http` when only in
 * configured http origins, null when it is not configured at all. A hostname
 * configured both ways counts as https (`assertConsistentOrigins` refuses that
 * configuration at boot).
 */
export function configuredHostScheme(
  host: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): 'https' | 'http' | null {
  const hostname = hostnameOfHost(host)
  if (!hostname) return null
  const seen = configuredHostSchemes(env).get(hostname)
  if (!seen) return null
  return seen.has('https') ? 'https' : 'http'
}

/**
 * Refuse a configuration that lists one hostname as both http and https. A
 * browser shares cookies between the ports of a hostname, so such a host cannot
 * keep a session on each scheme: the https side only reads `__Host-` cookies,
 * which would sign the http side out. Throws an Error naming the entries.
 */
export function assertConsistentOrigins(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const conflicts: Array<string> = []
  for (const [hostname, seen] of configuredHostSchemes(env)) {
    if (seen.size < 2) continue
    const entries = [...configuredOrigins(env)].filter(
      (o) => new URL(o).hostname === hostname,
    )
    conflicts.push(`${hostname}: ${entries.join(', ')}`)
  }
  if (conflicts.length === 0) return
  throw new Error(
    `CLIENT_URL / APP_BASE_URL list one hostname as both http and https (${conflicts.join('; ')}). ` +
      'A hostname can only be served over one scheme: cookies are shared between its ports, ' +
      'and a host configured as https accepts only the __Host- session cookie. ' +
      'Keep one scheme per hostname.',
  )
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
