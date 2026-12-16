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
export function originScheme(value: string | null | undefined): Scheme | null {
  const origin = value ? toOrigin(value) : null
  if (origin?.startsWith('https://')) return 'https'
  if (origin?.startsWith('http://')) return 'http'
  return null
}

/** The two schemes a session cookie is decided by. */
export type Scheme = 'https' | 'http'

/** The origins in one variable's value (a comma list), unparseable entries dropped. */
function originsOfList(value: string | undefined): Array<string> {
  const found: Array<string> = []
  for (const entry of (value ?? '').split(',')) {
    if (!entry.trim()) continue
    const origin = toOrigin(entry)
    // A non-hierarchical entry ("mailto:x", "localhost:3000") has the opaque origin "null".
    if (origin && origin !== 'null') found.push(origin)
  }
  return found
}

/** What the memoised answers below are keyed on. */
function originsKey(env: NodeJS.ProcessEnv): string {
  return `${env.CLIENT_URL ?? ''}\n${env.APP_BASE_URL ?? ''}`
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
  const key = originsKey(env)
  if (originsMemo?.key === key) return originsMemo.origins
  const origins = new Set<string>([
    ...originsOfList(env.CLIENT_URL),
    ...originsOfList(env.APP_BASE_URL),
  ])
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

type HostSchemes = ReadonlyMap<string, ReadonlySet<Scheme>>

let schemesMemo: { key: string; schemes: HostSchemes } | null = null

/** Schemes the configured origins use, per hostname (cookies ignore ports). */
function configuredHostSchemes(env: NodeJS.ProcessEnv): HostSchemes {
  const key = originsKey(env)
  if (schemesMemo?.key === key) return schemesMemo.schemes
  const schemes = new Map<string, Set<Scheme>>()
  for (const origin of configuredOrigins(env)) {
    const url = new URL(origin)
    const scheme = originScheme(origin)
    if (!scheme) continue
    const seen = schemes.get(url.hostname) ?? new Set<Scheme>()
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
 * configured both ways counts as https (`assertDeploymentOrigins` refuses that
 * configuration at boot).
 */
export function configuredHostScheme(
  host: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Scheme | null {
  const hostname = hostnameOfHost(host)
  if (!hostname) return null
  const seen = configuredHostSchemes(env).get(hostname)
  if (!seen) return null
  return seen.has('https') ? 'https' : 'http'
}

/** True when this process runs as a production deployment. */
export function isProduction(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'production'
}

/**
 * Refuse a configuration that lists one hostname as both http and https. A
 * browser shares cookies between the ports of a hostname, so such a host cannot
 * keep a session on each scheme: the https side only reads `__Host-` cookies,
 * which would sign the http side out. Throws an Error naming each entry and
 * the variable that holds it.
 */
export function assertConsistentOrigins(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const conflicts: Array<string> = []
  for (const [hostname, seen] of configuredHostSchemes(env)) {
    if (seen.size < 2) continue
    const holders: Array<string> = []
    for (const name of ['CLIENT_URL', 'APP_BASE_URL'] as const) {
      const entries = originsOfList(env[name]).filter(
        (o) => new URL(o).hostname === hostname,
      )
      if (entries.length > 0) holders.push(`${name} has ${entries.join(', ')}`)
    }
    conflicts.push(`${hostname}: ${holders.join('; ')}`)
  }
  if (conflicts.length === 0) return
  throw new Error(
    `One hostname is listed as both http and https (${conflicts.join(' | ')}). ` +
      'A hostname can only be served over one scheme: cookies are shared between its ports, ' +
      'and a host listed as https accepts only the __Host- session cookie. ' +
      'Remove the entry for the scheme the hostname is not served over.',
  )
}

/**
 * The checks every server process makes before it listens. A mixed hostname
 * is refused everywhere. In production the deployment must also list the
 * addresses users open: a request whose Host is not listed signs nobody in
 * (see `requestSchemeOf`), so a production server with nothing listed would
 * sign nobody in at all. Throws an Error that says what to set.
 */
export function assertDeploymentOrigins(
  env: NodeJS.ProcessEnv = process.env,
): void {
  assertConsistentOrigins(env)
  if (!isProduction(env) || configuredOrigins(env).size > 0) return
  throw new Error(
    'Production needs APP_BASE_URL (and CLIENT_URL for more addresses): neither is set, ' +
      'so no address could sign anyone in. Set APP_BASE_URL to the address users open ' +
      '(for example https://board.example.com), and list every other address ' +
      '(a LAN IP, an extra DNS name) in CLIENT_URL, comma separated. ' +
      'With docker run: -e APP_BASE_URL=https://board.example.com',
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

let hostsMemo: { key: string; hosts: ReadonlySet<string> } | null = null

/** Hosts (`host[:port]`, lower case) of the configured origins. */
function configuredHosts(env: NodeJS.ProcessEnv): ReadonlySet<string> {
  const key = originsKey(env)
  if (hostsMemo?.key === key) return hostsMemo.hosts
  const hosts = new Set([...configuredOrigins(env)].map((o) => new URL(o).host))
  hostsMemo = { key, hosts }
  return hosts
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
  return !isProduction(env) && isDevOrigin(normalized)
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
 * Host both carry the attacker's name, would count as same-origin. Outside
 * production the Host match stands, so a dev server works from any address.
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
  return !isProduction(env) || configuredHosts(env).has(requestHost)
}
