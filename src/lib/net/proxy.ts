// src/lib/net/proxy.ts
// Trusted-proxy helpers shared by the client-IP derivation (rate-limit.ts) and
// the per-request cookie decisions (auth/cookies.ts). A leaf module: it imports
// nothing from the app.
//
// TRUSTED_PROXY_IPS lists the addresses of the proxies in front of the app: exact
// IPv4 or IPv6 addresses and CIDR ranges, separated by commas or spaces. A
// forwarding header (X-Forwarded-For, X-Forwarded-Proto) is believed only when
// the TCP peer that sent the request is one of them. A client that reaches the
// app directly is the peer itself, so a header it writes is ignored and every
// such caller is keyed by its own address. Counting hops instead would believe any
// peer, and a LAN client that reaches a published app port would pick its own
// rate-limit key.

const V4_MAPPED_PREFIX = 0xffffn << 32n
const ALL_BITS = (1n << 128n) - 1n

/** One entry of TRUSTED_PROXY_IPS as a 128-bit network and mask (IPv4 is IPv4-mapped). */
export interface TrustedProxy {
  network: bigint
  mask: bigint
}

function ipv4Value(text: string): bigint | null {
  const parts = text.split('.')
  if (parts.length !== 4) return null
  let value = 0n
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet > 255) return null
    value = value * 256n + BigInt(octet)
  }
  return value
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
    const v4 = ipv4Value(address)
    return v4 === null ? null : V4_MAPPED_PREFIX | v4
  }
  let tail = 0n
  let groupsText = address
  const lastColon = address.lastIndexOf(':')
  if (address.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4Value(address.slice(lastColon + 1))
    if (v4 === null) return null
    tail = v4
    groupsText = `${address.slice(0, lastColon + 1)}0:0`
  }
  const halves = groupsText.split('::')
  if (halves.length > 2) return null
  const toGroups = (part: string): Array<string> | null => {
    if (part === '') return []
    const groups = part.split(':')
    return groups.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g)) ? groups : null
  }
  const head = toGroups(halves[0])
  const rest = halves.length === 2 ? toGroups(halves[1]) : []
  if (head === null || rest === null) return null
  const missing = 8 - head.length - rest.length
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null
  const groups = [...head, ...Array<string>(missing).fill('0'), ...rest]
  let value = 0n
  for (const group of groups)
    value = (value << 16n) | BigInt(parseInt(group, 16))
  return value | tail
}

/** A TRUSTED_PROXY_IPS entry (address or CIDR), or null when it is neither or is /0, which trusts every peer. */
export function parseTrustedProxy(entry: string): TrustedProxy | null {
  const slash = entry.indexOf('/')
  const address = parseAddress(slash < 0 ? entry : entry.slice(0, slash))
  if (address === null) return null
  const isV4 = !entry.slice(0, slash < 0 ? undefined : slash).includes(':')
  const max = isV4 ? 32 : 128
  let bits = max
  if (slash >= 0) {
    const text = entry.slice(slash + 1)
    if (!/^\d{1,3}$/.test(text)) return null
    bits = Number(text)
    if (bits > max || bits === 0) return null
  }
  const total = isV4 ? bits + 96 : bits
  const mask = (ALL_BITS << BigInt(128 - total)) & ALL_BITS
  return { network: address & mask, mask }
}

export interface ParsedTrustedProxies {
  proxies: ReadonlyArray<TrustedProxy>
  /** Entries that are neither an address nor a CIDR, or that trust everyone (/0). */
  invalid: ReadonlyArray<string>
}

let parsedMemo: { value: string; parsed: ParsedTrustedProxies } | null = null

/** The entries of a TRUSTED_PROXY_IPS value. */
export function parseTrustedProxies(
  value: string | undefined,
): ParsedTrustedProxies {
  const text = value ?? ''
  if (parsedMemo?.value === text) return parsedMemo.parsed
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
  const parsed = { proxies, invalid }
  parsedMemo = { value: text, parsed }
  return parsed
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

/**
 * The client address in an X-Forwarded-For value, believed only when the TCP
 * <peer> is a trusted proxy. Read from the right, past every entry that is
 * itself a trusted proxy: the first other entry is the address the outermost
 * trusted proxy saw. Null when the peer is not trusted, the header is empty, or
 * the entry that decides is not an address.
 */
export function trustedClientIp(
  header: string | null | undefined,
  peer: string | null | undefined,
  trustedProxyIps: string | undefined,
): string | null {
  if (!isTrustedPeer(peer, trustedProxyIps)) return null
  const { proxies } = parseTrustedProxies(trustedProxyIps)
  const entries = (header ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  for (let i = entries.length - 1; i >= 0; i--) {
    const address = parseAddress(entries[i])
    if (address === null) return null
    if (i === 0 || !isTrusted(address, proxies)) return entries[i]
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
  const entries = (header ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  return entries.length > 0 ? entries[entries.length - 1] : null
}

/**
 * The TCP peer of a request: the address the server's socket saw, which the
 * client cannot write. Null when the runtime does not expose it, which the
 * callers treat as "not a trusted proxy".
 */
export function requestPeer(request: Request): string | null {
  const carrier = request as Request & {
    ip?: unknown
    runtime?: { node?: { req?: { socket?: { remoteAddress?: unknown } } } }
  }
  const peer = carrier.ip ?? carrier.runtime?.node?.req?.socket?.remoteAddress
  return typeof peer === 'string' && peer !== '' ? peer : null
}

/**
 * The key for a caller that is not a trusted proxy: its own TCP peer address
 * (an IPv4-mapped IPv6 form reads as IPv4, a zone is dropped), or null when the
 * runtime exposes none. The peer is what the server's socket saw, so a client
 * cannot write it.
 */
export function peerKey(peer: string | null | undefined): string | null {
  if (!peer) return null
  const bare = peer.trim().replace(/%.*$/, '').toLowerCase()
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(bare)
  return mapped ? mapped[1] : bare || null
}

/** The values the retired hop count was set to. */
function isHopCount(value: string | undefined): boolean {
  const flag = (value ?? '').trim().toLowerCase()
  return flag === 'true' || /^[1-9]\d{0,2}$/.test(flag)
}

/**
 * Refuses a proxy configuration that would trust the wrong peer. Throws an
 * Error that says what to set:
 *   - a TRUSTED_PROXY_IPS entry that is not an address or CIDR, or is /0;
 *   - in production, TRUST_PROXY set to a hop count (retired: it believed any
 *     peer, so a client reaching the app directly chose its own X-Forwarded-For).
 */
export function assertTrustedProxyConfig(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const { invalid } = parseTrustedProxies(env.TRUSTED_PROXY_IPS)
  if (invalid.length > 0) {
    throw new Error(
      `TRUSTED_PROXY_IPS has ${invalid.length} entr${invalid.length === 1 ? 'y' : 'ies'} that ` +
        'is not an IPv4/IPv6 address or a CIDR range (such as 10.89.0.2 or 10.89.0.0/24; /0 trusts everyone): ' +
        `${invalid.map((entry) => JSON.stringify(entry)).join(', ')}.`,
    )
  }
  if (env.NODE_ENV === 'production' && isHopCount(env.TRUST_PROXY)) {
    throw new Error(
      'TRUST_PROXY (a count of proxy hops) is no longer read: it believed X-Forwarded-For from any peer, ' +
        'so a client that reaches the app directly could choose its own rate-limit key. ' +
        'Unset it and set TRUSTED_PROXY_IPS to the address of the proxy in front of the app ' +
        '(for example TRUSTED_PROXY_IPS=10.89.0.2); only requests from that address are believed.',
    )
  }
}
