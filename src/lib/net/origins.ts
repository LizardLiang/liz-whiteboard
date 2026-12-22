// src/lib/net/origins.ts
// Origin parsing and the origin allowlist, shared by the Socket.IO guard
// (auth/socket-guard.ts), the cookie decisions (auth/cookies.ts) and the
// login/register/logout Origin check (auth/origin-guard.ts). A leaf module: it
// imports nothing from the app but the leaf ./proxy (relative: vite.config.ts loads this file without the @/ alias).

import { assertTrustedProxyConfig, trustedProxyWarnings } from './proxy'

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
 * Every variable that holds an address the app publishes (discovery, resource
 * metadata) or reads. `single`: one address per variable, so a comma is part of
 * the value, not a separator. `origin`: the variable names an address users open,
 * so it counts for the plain-http-on-a-DNS-name check.
 */
const ADDRESS_VARIABLES: ReadonlyArray<{
  name: string
  single: boolean
  origin: boolean
}> = [
  { name: 'APP_BASE_URL', single: false, origin: true },
  { name: 'CLIENT_URL', single: false, origin: true },
  { name: 'PUBLIC_ORIGIN', single: false, origin: true },
  { name: 'OAUTH_ISSUER', single: true, origin: true },
  { name: 'MCP_RESOURCE_URI', single: true, origin: false },
  { name: 'COLLAB_RESOURCE_URI', single: true, origin: false },
]

/** The addresses one variable holds: the whole value, or a comma list. */
function addressesOf(
  variable: (typeof ADDRESS_VARIABLES)[number],
  value: string,
): Array<string> {
  if (variable.single) {
    return value.trim() ? [value.trim()] : []
  }
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

/**
 * True when an address is not a plain http(s) URL. Allow-list, and it never
 * looks for the secret: a secret can be spelled in more ways than any parser
 * reads (`u:80/x@host`, `Zm9v/cXV4@host`, `u:80\x@host`, a fullwidth `@`), so
 * the delimiter itself is refused. The value must start with `http://` or
 * `https://`, hold no `@` or `\` anywhere (in its NFKC form too; a real `@` in
 * a path is written `%40`), parse, and have no query or fragment.
 */
export function isUnsafeAddress(text: string): boolean {
  if (!/^https?:\/\//i.test(text)) return true
  const folded = text.normalize('NFKC')
  if (/[@\\]/.test(text) || /[@\\]/.test(folded)) return true
  if (/[?#]/.test(folded)) return true
  try {
    const url = new URL(text)
    return (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username !== '' ||
      url.password !== ''
    )
  } catch {
    return true
  }
}

/**
 * The address variables with an entry that is not a plain URL (see
 * isUnsafeAddress). Names only: the value may hold a secret.
 */
export function unsafeAddressVariables(
  env: NodeJS.ProcessEnv = process.env,
): Array<string> {
  return ADDRESS_VARIABLES.filter((variable) =>
    addressesOf(variable, env[variable.name] ?? '').some(isUnsafeAddress),
  ).map((variable) => variable.name)
}

/** Throws, naming the variables but never their values, when an address is not a plain URL. */
function assertPlainAddresses(env: NodeJS.ProcessEnv): void {
  const names = unsafeAddressVariables(env)
  if (names.length === 0) return
  throw new Error(
    `${names.join(', ')} ${names.length === 1 ? 'has' : 'have'} an address that is not a plain URL ` +
      'such as https://board.example.com: it does not start with http:// or https://, does not parse, ' +
      'has a ? or # in it, or has an @ or a backslash anywhere (a username or password: ' +
      'https://user:secret@host; write an @ that belongs in a path as %40). ' +
      'The app publishes these addresses (OAuth discovery, resource metadata) and logs them, ' +
      'so a secret in one would be served to anyone. ' +
      'Write each address with its scheme and without credentials; remove them from the value ' +
      '(the value is not printed here).',
  )
}

/** The opt-in that lets a production server run on plain http at a DNS name. */
export const INSECURE_HOSTNAMES_VARIABLE = 'ALLOW_INSECURE_HTTP_HOSTNAMES'

/**
 * True for the one shape a sibling site can attack: a DNS name with a dot, such
 * as `board.example.com`. Not affected: IP literals (v4 and v6) and loopback
 * names, which have no parent domain; and single-label names (`boardserver`),
 * whose parent is a public suffix the browser refuses as a cookie Domain, so
 * no other site can write a cookie that reaches them. `board.local` and other
 * dotted LAN names count as DNS names.
 */
function isSharedParentHostname(hostname: string): boolean {
  const name = hostname.replace(/\.$/, '').toLowerCase()
  if (name.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(name)) return false
  if (isLoopbackName(name)) return false
  return name.includes('.')
}

/**
 * The `VARIABLE=entry` pairs that name a plain `http://` address on a dotted DNS
 * name. On plain http a sibling site on the same parent domain can write the
 * only session cookie (a `Domain=` cookie, or a flood that evicts the user's),
 * so it can swap a user's session for its own or lock the user out.
 */
export function insecureHostnameEntries(
  env: NodeJS.ProcessEnv = process.env,
): Array<string> {
  const found: Array<string> = []
  for (const variable of ADDRESS_VARIABLES.filter((v) => v.origin)) {
    const name = variable.name
    for (const value of addressesOf(variable, env[name] ?? '')) {
      let url: URL
      try {
        url = new URL(value)
      } catch {
        continue
      }
      if (url.protocol === 'http:' && isSharedParentHostname(url.hostname)) {
        // The origin, not the entry: a `user:pw@` in the value stays out of the log.
        found.push(`${name}=${url.origin}`)
      }
    }
  }
  return found
}

/** True when the operator has accepted plain http on a DNS name. */
export function insecureHostnamesAllowed(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return ['1', 'true'].includes(
    (env[INSECURE_HOSTNAMES_VARIABLE] ?? '').trim().toLowerCase(),
  )
}

const INSECURE_RISK =
  'On plain http, any other site on the same parent domain can write a session cookie ' +
  'this app reads: it can sign your users into its own account (their work lands there) ' +
  'or lock them out.'

/**
 * Throws unless the operator opted in. Returns the entries they accepted.
 */
function acceptedInsecureEntries(env: NodeJS.ProcessEnv): Array<string> {
  const entries = insecureHostnameEntries(env)
  if (entries.length === 0 || insecureHostnamesAllowed(env)) return entries
  throw new Error(
    `Plain http on a DNS name is refused in production: ${entries.join(', ')}. ` +
      `${INSECURE_RISK} ` +
      'Fix it one of two ways: serve the app over https and use https:// addresses, ' +
      `or set ${INSECURE_HOSTNAMES_VARIABLE}=1 to accept the risk. ` +
      'IP addresses (http://192.168.1.2:3000), localhost and single-label names ' +
      '(http://boardserver:3000) are not affected.',
  )
}

/**
 * The checks every server process makes before it listens. A mixed hostname
 * is refused everywhere. In production the deployment must also list the
 * addresses users open: a request whose Host is not listed signs nobody in
 * (see `requestSchemeOf`), so a production server with nothing listed would
 * sign nobody in at all. Every address variable must be a plain http(s) URL (no
 * credentials, query or fragment), and the proxy settings must be usable. Throws an
 * Error that says what to set, naming variables but never their values. Returns the plain
 * http DNS-name entries a production operator opted in to (empty otherwise).
 */
export function assertDeploymentOrigins(
  env: NodeJS.ProcessEnv = process.env,
): Array<string> {
  assertPlainAddresses(env)
  assertConsistentOrigins(env)
  assertTrustedProxyConfig(env)
  if (!isProduction(env)) return []
  const accepted = acceptedInsecureEntries(env)
  if (configuredOrigins(env).size > 0) return accepted
  throw new Error(
    'Production needs APP_BASE_URL (and CLIENT_URL for more addresses): neither is set, so no address could sign anyone in. ' +
      'Set APP_BASE_URL to the address users open ' +
      '(for example https://board.example.com), and list every other address ' +
      '(a LAN IP, an extra DNS name) in CLIENT_URL, comma separated. ' +
      'With docker run: -e APP_BASE_URL=https://board.example.com',
  )
}

/**
 * `assertDeploymentOrigins` for a process entry point: print the refusal under
 * `[<tag>]` and exit 1, so a bad deployment never listens.
 */
export function assertDeploymentOriginsOrExit(
  tag: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  let accepted: Array<string> = []
  try {
    accepted = assertDeploymentOrigins(env)
  } catch (error) {
    console.error(`[${tag}] ${(error as Error).message}`)
    process.exit(1)
  }
  for (const warning of trustedProxyWarnings(env)) {
    console.warn(`[${tag}] WARNING: ${warning}`)
  }
  if (accepted.length > 0) {
    console.warn(
      `[${tag}] WARNING: ${INSECURE_HOSTNAMES_VARIABLE} is set and these addresses use plain http on a DNS name: ${accepted.join(', ')}. ${INSECURE_RISK} Use https to close this.`,
    )
  }
}

/** True for a name that only this machine can reach: localhost, *.localhost, 127.x, ::1. */
export function isLoopbackName(name: string): boolean {
  const bare = name.toLowerCase().replace(/^\.+/, '')
  return (
    bare === 'localhost' ||
    bare.endsWith('.localhost') ||
    /^127\.\d+\.\d+\.\d+$/.test(bare) ||
    bare === '[::1]' ||
    bare === '::1'
  )
}

/**
 * Warnings for a development server (the Vite dev server): it is not a
 * deployment. Dev accepts any localhost or private-LAN origin it was not told
 * about, so a server reachable beyond this machine is open to whoever reaches it.
 *   - `NODE_ENV=production` under the dev server: the production rules apply to
 *     a server that was not built for them.
 *   - Bound beyond loopback (`host` other than a loopback name, or Vite's
 *     `allowedHosts` naming a non-loopback host) without APP_BASE_URL / CLIENT_URL listing the
 *     addresses users open: behind an https tunnel on a shared parent domain a
 *     sibling's planted cookie is read for a visitor who has no `__Host-` one.
 *     Listing the tunnel's https origin makes the dev server read only the
 *     `__Host-` cookie for that host.
 */
export function devExposureWarnings(
  options: {
    host?: string | boolean
    allowedHosts?: true | ReadonlyArray<string>
  },
  env: NodeJS.ProcessEnv = process.env,
): Array<string> {
  const warnings: Array<string> = []
  if (isProduction(env)) {
    warnings.push(
      'NODE_ENV=production is set, but this is the development server: use `bun run build` and `bun run serve` for a deployment.',
    )
  }
  const host = options.host
  const bound =
    host === true || (typeof host === 'string' && !isLoopbackName(host))
  const allowed =
    options.allowedHosts === true ||
    (Array.isArray(options.allowedHosts) &&
      options.allowedHosts.some((name) => !isLoopbackName(name)))
  if ((bound || allowed) && configuredOrigins(env).size === 0) {
    warnings.push(
      `The development server is reachable beyond localhost (${[bound ? (host === true ? '--host' : `host ${String(host)}`) : '', allowed ? 'allowedHosts' : ''].filter(Boolean).join(', ')}) ` +
        'and APP_BASE_URL / CLIENT_URL list no address: it accepts any localhost or LAN origin and is not for deployment. ' +
        'Behind an https tunnel, list the tunnel origin in CLIENT_URL (for example https://dev.example.com): the host then reads only the __Host- session cookie, which a sibling subdomain cannot plant.',
    )
  }
  return warnings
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

/**
 * A cookie-authenticated socket handshake needs proof that it came from one of
 * our own pages: an allowed Origin, or, when the browser left Origin out of a
 * same-origin request, `Sec-Fetch-Site: same-origin` or `none`. A handshake
 * that authenticates with a bearer token carries no ambient credential and does
 * not use this rule.
 */
export function isCookieHandshakeOriginOk(
  headers: {
    origin?: string
    host?: string
    'sec-fetch-site'?: string
  },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (headers.origin !== undefined) {
    return (
      headers.origin !== '' && isOriginAllowed(headers.origin, headers.host, env)
    )
  }
  const site = headers['sec-fetch-site']
  return site === 'same-origin' || site === 'none'
}

/**
 * Whether a state-changing request that signs in by cookie provably came from
 * one of our own pages: the one rule behind the server functions, the sign-in
 * calls and both upload routes. A present Origin must be allowed (see
 * `isOriginAllowed`). With no Origin, a browser that says the request is
 * cross-site or same-site is refused; both headers missing means a non-browser
 * client, which chooses its own headers anyway.
 */
export function isSameOriginRequest(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const origin = request.headers.get('origin')
  if (origin !== null) {
    return (
      origin !== '' &&
      isOriginAllowed(origin, request.headers.get('host') ?? undefined, env)
    )
  }
  const site = request.headers.get('sec-fetch-site')
  return site !== 'cross-site' && site !== 'same-site'
}
