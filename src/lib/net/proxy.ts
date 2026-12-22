// src/lib/net/proxy.ts
// Trusted-proxy helpers shared by the client-IP derivation (rate-limit.ts) and
// the per-request cookie decisions (auth/cookies.ts). A leaf module: it imports
// nothing from the app.
//
// TRUSTED_PROXY_IPS lists the addresses of the proxies in front of the app: exact
// IPv4 or IPv6 addresses (a /32 or /128 counts as exact), separated by commas or
// spaces. A wider CIDR range is refused at boot unless TRUSTED_PROXY_ALLOW_RANGES=1. A
// forwarding header (X-Forwarded-For, X-Forwarded-Proto) is believed only when
// the TCP peer that sent the request is one of them. A client that reaches the
// app directly is the peer itself, so a header it writes is ignored and every
// such caller is keyed by its own address.

import { ipv4ToInt } from './ipv4'
import { ipv6ToBigInt } from './ipv6'

const V4_MAPPED_PREFIX = 0xffffn << 32n
const ALL_BITS = (1n << 128n) - 1n
/** The shortest range a TRUSTED_PROXY_IPS entry may be, as a 128-bit prefix: /8 of IPv4, /32 of IPv6. */
const MIN_V4_TOTAL_BITS = 104
const MIN_V6_BITS = 32
/** The opt-in that lets TRUSTED_PROXY_IPS hold a range wider than one address. */
export const ALLOW_RANGES_VARIABLE = 'TRUSTED_PROXY_ALLOW_RANGES'

/** One entry of TRUSTED_PROXY_IPS as a 128-bit network and mask (IPv4 is IPv4-mapped). */
export interface TrustedProxy {
  network: bigint
  mask: bigint
  /** The entry as written. */
  entry: string
}

/**
 * An address as a 128-bit number: IPv6 as is, IPv4 and the IPv4-mapped form
 * (::ffff:a.b.c.d) as the same mapped number, so one rule covers both spellings.
 * A zone (%eth0) and brackets are dropped. Null when it is not an address.
 */
export function parseAddress(text: string): bigint | null {
  let address = text.trim()
  if (address.startsWith('[') && address.endsWith(']')) {
    address = address.slice(1, -1)
  }
  const zone = address.indexOf('%')
  if (zone >= 0) address = address.slice(0, zone)
  if (!address.includes(':')) {
    const v4 = ipv4ToInt(address)
    return v4 === null ? null : V4_MAPPED_PREFIX | BigInt(v4)
  }
  return ipv6ToBigInt(address)
}

/**
 * A TRUSTED_PROXY_IPS entry (address or CIDR), or null when it is neither or
 * is a range wide enough to trust whole networks: shorter than /8 (IPv4) or
 * /32 (IPv6), which includes /0 and ranges that hold all of IPv4
 * (`::ffff:0:0/96`, `::/32`).
 */
export function parseTrustedProxy(entry: string): TrustedProxy | null {
  const slash = entry.indexOf('/')
  const addressText = slash < 0 ? entry : entry.slice(0, slash)
  // A zone names an interface; the match ignores it, so an entry with one would trust every interface.
  if (addressText.includes('%')) return null
  const address = parseAddress(addressText)
  if (address === null) return null
  const isV4 = !addressText.includes(':')
  const max = isV4 ? 32 : 128
  let bits = max
  if (slash >= 0) {
    const text = entry.slice(slash + 1)
    if (!/^\d{1,3}$/.test(text)) return null
    bits = Number(text)
    if (bits > max) return null
  }
  const total = isV4 ? bits + 96 : bits
  const mask = (ALL_BITS << BigInt(128 - total)) & ALL_BITS
  const network = address & mask
  // Does the range overlap the IPv4-mapped block (all of IPv4)? Compare the bits both fix.
  const shared = mask & (ALL_BITS << 32n)
  const holdsIpv4 = (network & shared) === (V4_MAPPED_PREFIX & shared)
  if (total < (holdsIpv4 ? MIN_V4_TOTAL_BITS : MIN_V6_BITS)) return null
  return { network, mask, entry }
}

export interface ParsedTrustedProxies {
  proxies: ReadonlyArray<TrustedProxy>
  /** Entries that are neither an address nor a CIDR, have a zone (%eth0), or are shorter than /8 (IPv4) or /32 (IPv6). */
  invalid: ReadonlyArray<string>
}

/** The entries of a TRUSTED_PROXY_IPS value. */
export function parseTrustedProxies(
  value: string | undefined,
): ParsedTrustedProxies {
  const text = value ?? ''
  if (lastParsed?.text === text) return lastParsed.parsed
  const parsed = parseTrustedProxyList(text)
  lastParsed = { text, parsed }
  return parsed
}

/** The last value parsed: a request reads the same value two or three times. */
let lastParsed: { text: string; parsed: ParsedTrustedProxies } | null = null

function parseTrustedProxyList(text: string): ParsedTrustedProxies {
  const proxies: Array<TrustedProxy> = []
  const invalid: Array<string> = []
  for (const entry of text.split(/[\s,]+/).filter(Boolean)) {
    const proxy = parseTrustedProxy(entry)
    if (proxy === null) {
      invalid.push(entry)
    } else {
      proxies.push(proxy)
    }
  }
  return { proxies, invalid }
}

function isTrusted(
  address: bigint,
  proxies: ReadonlyArray<TrustedProxy>,
): boolean {
  return proxies.some((p) => (address & p.mask) === p.network)
}

/** True when <peer> (the TCP peer address) is listed in <trustedProxyIps>. */
export function isTrustedPeer(
  peer: string | null | undefined,
  trustedProxyIps: string | undefined,
): boolean {
  if (!peer) return false
  const address = parseAddress(peer)
  if (address === null) return false
  return isTrusted(address, parseTrustedProxies(trustedProxyIps).proxies)
}

/** The entries of a comma-separated forwarding header, trimmed, empty ones dropped. */
function forwardedEntries(header: string | null | undefined): Array<string> {
  return (header ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

/**
 * The rate-limit key of a client address: an IPv4 or IPv4-mapped address as
 * dotted quad, any other IPv6 address as its /64 (one household or host owns a
 * whole /64, so a /128 key would give it unlimited buckets). An unparseable text
 * is kept lower-cased; null for an empty one.
 */
export function clientKey(address: string | null | undefined): string | null {
  const text = (address ?? '').trim().toLowerCase()
  if (!text) return null
  const value = parseAddress(text)
  if (value === null) return text
  const v4 = v4Of(value)
  if (v4 !== null) return octets(v4).join('.')
  return `${groupsAt(value, [112n, 96n, 80n, 64n]).join(':')}::/64`
}

/** The IPv4 number of an IPv4 or IPv4-mapped address, null for any other. */
function v4Of(value: bigint): number | null {
  return value >> 32n === 0xffffn ? Number(value & 0xffffffffn) : null
}

function octets(v4: number): Array<number> {
  return [v4 >>> 24, (v4 >>> 16) & 255, (v4 >>> 8) & 255, v4 & 255]
}

/** The 16-bit groups of <value> whose lowest bit sits at each shift, in hex. */
function groupsAt(value: bigint, shifts: Array<bigint>): Array<string> {
  return shifts.map((shift) => ((value >> shift) & 0xffffn).toString(16))
}

/**
 * The network a client key (see clientKey) belongs to: an IPv4 or IPv4-mapped
 * address as its /24, an IPv6 address as its /48 (what one site or customer is
 * given), so a limit on it holds against a holder of many addresses. A key that
 * is not an address (such as "unknown") is returned as is.
 */
export function networkKey(key: string): string {
  const slash = key.indexOf('/')
  const value = parseAddress(slash < 0 ? key : key.slice(0, slash))
  if (value === null) return key
  const v4 = v4Of(value)
  if (v4 !== null) return `${octets(v4).slice(0, 3).join('.')}.0/24`
  return `${groupsAt(value, [112n, 96n, 80n]).join(':')}::/48`
}

/** A range as a 128-bit network and mask; an IPv4 range is IPv4-mapped. */
function rangeOf(base: string, bits: number): { network: bigint; mask: bigint } {
  const total = base.includes(':') ? bits : bits + 96
  const mask = (ALL_BITS << BigInt(128 - total)) & ALL_BITS
  return { network: (parseAddress(base) ?? 0n) & mask, mask }
}

/** Where a client address is no real user's: loopback, private, link-local, shared (CGNAT) and unique-local. */
const LOCAL_V4 = [
  rangeOf('10.0.0.0', 8),
  rangeOf('127.0.0.0', 8),
  rangeOf('169.254.0.0', 16),
  rangeOf('172.16.0.0', 12),
  rangeOf('192.168.0.0', 16),
  rangeOf('100.64.0.0', 10),
]
const LOCAL_V6 = [rangeOf('::', 48), rangeOf('fc00::', 7), rangeOf('fe80::', 10)]

/**
 * True when a client or network key (see clientKey, networkKey) is a loopback,
 * private, link-local, shared (100.64/10) or unique-local address: the address a
 * proxy or a container runtime shows, not one a user connects from.
 */
export function isLocalKey(key: string): boolean {
  const slash = key.indexOf('/')
  const value = parseAddress(slash < 0 ? key : key.slice(0, slash))
  if (value === null) return false
  const ranges = v4Of(value) === null ? LOCAL_V6 : LOCAL_V4
  return ranges.some((r) => (value & r.mask) === r.network)
}

/**
 * The client key (see clientKey) of the address in an X-Forwarded-For value,
 * believed only when the TCP <peer> is a trusted proxy. Read from the right,
 * past every entry that is itself a trusted proxy: the first other entry is the
 * address the outermost trusted proxy saw; when every entry is a trusted proxy,
 * the left-most one. Null when the peer is not trusted, the header is empty, or
 * the entry that decides is not an address.
 */
export function trustedClientIp(
  header: string | null | undefined,
  peer: string | null | undefined,
  trustedProxyIps: string | undefined,
): string | null {
  if (!isTrustedPeer(peer, trustedProxyIps)) return null
  const { proxies } = parseTrustedProxies(trustedProxyIps)
  const entries = forwardedEntries(header)
  for (let i = entries.length - 1; i >= 0; i--) {
    const address = parseAddress(entries[i])
    if (address === null) return null
    if (i === 0 || !isTrusted(address, proxies)) return clientKey(entries[i])
  }
  return null
}

/**
 * The right-most entry of X-Forwarded-Proto, believed only when the TCP <peer>
 * is a trusted proxy: it is the one that proxy wrote or passed on.
 */
export function trustedForwardedProto(
  header: string | null | undefined,
  peer: string | null | undefined,
  trustedProxyIps: string | undefined,
): string | null {
  if (!isTrustedPeer(peer, trustedProxyIps)) return null
  const entries = forwardedEntries(header)
  return entries.length > 0 ? entries[entries.length - 1] : null
}
/**
 * Header a server entry writes the TCP peer address into, for a runtime whose
 * Request does not carry the socket (the Vite dev server builds it in a worker).
 */
export const PEER_IP_HEADER = 'x-liz-peer-ip'

interface PeerStampTarget {
  headers: Record<string, string | Array<string> | undefined>
  rawHeaders: Array<string>
  socket: { remoteAddress?: string }
}

/**
 * Record the direct TCP peer as PEER_IP_HEADER on a Node request, replacing any
 * value the client sent. Every server entry that serves requests calls this, so
 * requestPeer never reads a value a client wrote. It writes `rawHeaders` as well
 * as `headers`: srvx builds the web Request that reaches the server functions
 * from `rawHeaders`.
 */
export function stampPeerIp(req: PeerStampTarget): void {
  const peer = req.socket.remoteAddress ?? ''
  req.headers[PEER_IP_HEADER] = peer
  for (let i = req.rawHeaders.length - 2; i >= 0; i -= 2) {
    if (req.rawHeaders[i].toLowerCase() === PEER_IP_HEADER) {
      req.rawHeaders.splice(i, 2)
    }
  }
  req.rawHeaders.push(PEER_IP_HEADER, peer)
}

/**
 * The TCP peer of a request: the address the server's socket saw, which the
 * client cannot write. It comes from the runtime's Request, or else from the
 * stamp the server entry wrote (stampPeerIp). Null when neither is there, which
 * the callers treat as "not a trusted proxy".
 */
export function requestPeer(request: Request): string | null {
  const carrier = request as Request & {
    ip?: unknown
    runtime?: { node?: { req?: { socket?: { remoteAddress?: unknown } } } }
  }
  const peer =
    carrier.ip ??
    carrier.runtime?.node?.req?.socket?.remoteAddress ??
    request.headers.get(PEER_IP_HEADER)
  return typeof peer === 'string' && peer !== '' ? peer : null
}

/** True when the operator has accepted ranges in TRUSTED_PROXY_IPS. */
function rangesAllowed(env: NodeJS.ProcessEnv): boolean {
  return ['1', 'true'].includes(
    (env[ALLOW_RANGES_VARIABLE] ?? '').trim().toLowerCase(),
  )
}

/** The STACK_GATEWAY value that says no gateway check is wanted. */
const NO_GATEWAY = 'none'

/** The values the retired hop count was set to. */
function isHopCount(value: string | undefined): boolean {
  const flag = (value ?? '').trim().toLowerCase()
  return flag === 'true' || /^[1-9]\d{0,2}$/.test(flag)
}

/**
 * Refuses a proxy configuration that would trust the wrong peer. Throws an
 * Error that says what to set:
 *   - a TRUSTED_PROXY_IPS entry that is not an address or CIDR, has a zone
 *     (%eth0), or is a range shorter than /8 (IPv4) or /32 (IPv6);
 *   - a TRUSTED_PROXY_IPS entry wider than one address, unless
 *     TRUSTED_PROXY_ALLOW_RANGES=1 (a client from a runtime that rewrites the
 *     source to the gateway would be believed as a proxy);
 *   - a range in TRUSTED_PROXY_IPS while STACK_GATEWAY is unset (set it to the
 *     gateway, or to "none" to accept the risk);
 *   - a TRUSTED_PROXY_IPS entry that contains STACK_GATEWAY, the address a
 *     request to a published port arrives from;
 *   - in production, TRUST_PROXY set to a hop count (retired: it believed any
 *     peer, so a client reaching the app directly chose its own X-Forwarded-For).
 */
export function assertTrustedProxyConfig(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const { proxies, invalid } = parseTrustedProxies(env.TRUSTED_PROXY_IPS)
  if (invalid.length > 0) {
    throw new Error(
      `TRUSTED_PROXY_IPS has ${invalid.length} entr${invalid.length === 1 ? 'y' : 'ies'} that ` +
        'is not an IPv4/IPv6 address or a CIDR range (such as 10.89.0.254 or 10.89.0.248/29), has a zone ' +
        '(a % suffix such as fe80::1%eth0), or is a range shorter than /8 (IPv4) or /32 (IPv6), ' +
        'which would trust whole networks: ' +
        `${invalid.map((entry) => JSON.stringify(entry)).join(', ')}.`,
    )
  }
  const ranges = proxies.filter((p) => p.mask !== ALL_BITS)
  if (ranges.length > 0 && !rangesAllowed(env)) {
    throw new Error(
      `TRUSTED_PROXY_IPS has ${ranges.length === 1 ? 'a range' : 'ranges'} wider than one address: ` +
        `${ranges.map((p) => JSON.stringify(p.entry)).join(', ')}. ` +
        'Every address in a range is believed when it sends X-Forwarded-For, and Docker Desktop, rootless Docker and Podman ' +
        'rewrite the source of a published-port client to the network gateway, which a range would hold: ' +
        'that client could choose its own rate-limit key. List the proxy by its exact address ' +
        '(such as 10.89.0.254; a /32 or /128 is exact), or set ' +
        `${ALLOW_RANGES_VARIABLE}=1 to accept ranges (then STACK_GATEWAY must be set to the network gateway, or to "${NO_GATEWAY}" to accept the risk; the /8 and /32 floors apply, and one warning is logged for each range).`,
    )
  }
  const gatewayText = (env.STACK_GATEWAY ?? '').trim()
  if (ranges.length > 0 && !gatewayText) {
    throw new Error(
      `TRUSTED_PROXY_IPS has a range and ${ALLOW_RANGES_VARIABLE} is set, but STACK_GATEWAY is not set, so the range cannot be checked ` +
        'against the address a published-port client arrives from. Set STACK_GATEWAY to the network gateway (such as 10.89.0.1), ' +
        `or to "${NO_GATEWAY}" to accept that a range may hold it.`,
    )
  }
  const noGateway = gatewayText.toLowerCase() === NO_GATEWAY
  const gateway = gatewayText && !noGateway ? parseAddress(gatewayText) : null
  if (gatewayText && !noGateway && gateway === null) {
    throw new Error(
      'STACK_GATEWAY is not an IPv4/IPv6 address (write the gateway alone, such as 10.89.0.1, without a prefix length, or "none"), so TRUSTED_PROXY_IPS cannot be checked against it.',
    )
  }
  const holder =
    gateway === null ? undefined : proxies.find((p) => isTrusted(gateway, [p]))
  if (holder) {
    throw new Error(
      `TRUSTED_PROXY_IPS entry ${JSON.stringify(holder.entry)} contains the network gateway (STACK_GATEWAY). ` +
        'Traffic to a published port arrives from the gateway, so a client that reaches the app directly would be ' +
        "believed as a proxy and could choose its own rate-limit key. List the proxy's own address, " +
        'an exact one such as 10.89.0.254, and keep any range clear of the gateway and of every address clients arrive from.',
    )
  }
  if (env.NODE_ENV === 'production' && isHopCount(env.TRUST_PROXY)) {
    throw new Error(
      'TRUST_PROXY (a count of proxy hops) is no longer read: it believed X-Forwarded-For from any peer, ' +
        'so a client that reaches the app directly could choose its own rate-limit key. ' +
        'Unset it and set TRUSTED_PROXY_IPS to the address of the proxy in front of the app ' +
        '(for example TRUSTED_PROXY_IPS=10.89.0.254); only requests from that address are believed.',
    )
  }
}

/**
 * One warning per TRUSTED_PROXY_IPS entry wider than a single address (/32 of
 * IPv4, /128 of IPv6): every address in the range is believed when it sends a
 * forwarding header, and a client arriving from one of them chooses its own key.
 */
export function trustedProxyWarnings(
  env: NodeJS.ProcessEnv = process.env,
): Array<string> {
  const retired = env.TRUSTED_PROXIES?.trim()
    ? [
        'TRUSTED_PROXIES is not read. List the address of the proxy in front of the app in TRUSTED_PROXY_IPS; ' +
          'until then no proxy is trusted and every client behind one shares its rate-limit bucket.',
      ]
    : []
  const ranges = parseTrustedProxies(env.TRUSTED_PROXY_IPS)
    .proxies.filter((p) => p.mask !== ALL_BITS)
    .map(
      (p) =>
        `TRUSTED_PROXY_IPS entry ${JSON.stringify(p.entry)} is a range, not one address: every address in it is believed when it sends X-Forwarded-For. ` +
        "Use the proxy's exact address, and keep a range clear of the network gateway and of every address clients arrive from.",
    )
  return [...retired, ...ranges]
}
