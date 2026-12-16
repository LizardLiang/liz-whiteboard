// src/lib/rate-limit.ts
// Shared per-IP fixed-window rate limiter + trusted-proxy client-IP
// extraction. Used by every route with a per-IP limit (oauth register,
// collab-token, the JWT API routes, attachment upload).
//
// A well-behaved proxy APPENDS the peer it saw to X-Forwarded-For (nginx's
// `$proxy_add_x_forwarded_for`), so the left side of the header is whatever the
// client sent and only the entries the trusted proxies wrote, counted from the
// right, can be believed. Trusting the FIRST entry would let any caller rotate
// the header and get a fresh rate-limit bucket on every request.
//
// TRUST_PROXY is the number of trusted proxy hops in front of the app. "1" or
// "true" means one hop, a positive integer means that many, and anything else
// (unset, "", "0", "false", "off", "no", "disabled", garbage) means none: the
// headers are ignored and every caller shares the key "unknown". Without that
// a client that reaches the app directly (`docker run -p 3000:3000`) could
// forge the header to get a fresh bucket per request, and routes with only a
// per-IP limit (collab-token, oauth register) would allow that many requests
// per window for ALL clients together. Set it whenever a proxy fronts the app.
//
// With N hops, each trusted proxy appended the peer it saw, so the client is
// the Nth entry from the right; everything left of it is client-supplied.
//
// This is the only place a client IP is derived.

/** Trusted proxy hop count from a TRUST_PROXY value; 0 means untrusted. */
export function parseTrustedHops(value: string | undefined): number {
  const flag = (value ?? '').trim().toLowerCase()
  if (flag === '1' || flag === 'true') return 1
  if (/^[1-9]\d{0,2}$/.test(flag)) return Number(flag)
  return 0
}

let warnedSharedEdgeAddress = false

/** Test seam: lets the one-time warning fire again. */
export function resetSharedEdgeWarning(): void {
  warnedSharedEdgeAddress = false
}

/** The address as a 32-bit number, or null when it is not a dotted IPv4. */
function ipv4ToInt(address: string): number | null {
  const match =
    /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(
      address.trim(),
    )
  if (!match) return null
  const octets = match.slice(1).map(Number)
  if (octets.some((octet) => octet > 255)) return null
  return (
    ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0
  )
}

function ipv4InSubnet(address: string, subnet: string): boolean {
  const [base, bits, ...rest] = subnet.trim().split('/')
  const prefix = Number(bits)
  const start = ipv4ToInt(base)
  const ip = ipv4ToInt(address)
  if (
    rest.length > 0 ||
    start === null ||
    ip === null ||
    !/^\d{1,2}$/.test(bits) ||
    prefix > 32
  )
    return false
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0
  return (ip & mask) === (start & mask)
}

// STACK_SUBNET is the compose network the app and the proxy share. A real
// client never has an address inside it, so a key inside it means a proxy hop
// was not recognised as trusted (the edge's own address ended up as the client)
// and every client behind it shares one bucket. This holds for any edge
// topology, so it is checked here instead of listing the topologies; say so once.
function warnWhenKeyIsInsideStack(ip: string): void {
  if (warnedSharedEdgeAddress) return
  const subnet = (process.env.STACK_SUBNET ?? '').trim()
  if (!subnet || !ipv4InSubnet(ip, subnet)) return
  warnedSharedEdgeAddress = true
  console.warn(
    `[rate-limit] a client is keyed by ${ip}, an address inside the stack ` +
      `network ${subnet}. Real users have no such address: a proxy hop was ` +
      'not recognised as trusted, so every user behind it shares one ' +
      'rate-limit bucket. Set EDGE_TRUSTED_PROXY on the proxy service to the ' +
      'address the edge connects from (see the liz-whiteboard-mcp README, ' +
      '"Edge nginx"). Ignore this when you are testing from the host.',
  )
}
export function extractClientIp(request: Request): string {
  const hopCount = parseTrustedHops(process.env.TRUST_PROXY)
  if (hopCount === 0) return 'unknown'
  const hops = (request.headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((hop) => hop.trim())
    .filter(Boolean)
  // Fewer entries than trusted hops: the request skipped a proxy, so no entry
  // is known to be proxy-written.
  if (hops.length < hopCount) return 'unknown'
  const ip = hops[hops.length - hopCount]
  warnWhenKeyIsInsideStack(ip)
  return ip
}

interface RateLimitEntry {
  count: number
  windowStart: number
}

export interface RateLimiter {
  /** Returns true if `ip` is within the configured limit, false if it exceeds it. */
  check: (ip: string) => boolean
  /** Clears all tracked windows. For tests only. */
  reset: () => void
}

/**
 * Create an in-process fixed-window rate limiter (resets on restart).
 * Each call to check() with the same `ip` within `windowMs` of the first
 * call increments a counter; once the counter exceeds `max`, check()
 * returns false until the window rolls over.
 */
export function createFixedWindowRateLimiter(opts: {
  max: number
  windowMs: number
}): RateLimiter {
  const map = new Map<string, RateLimitEntry>()

  return {
    check(ip: string): boolean {
      const now = Date.now()
      const entry = map.get(ip)
      if (!entry || now - entry.windowStart >= opts.windowMs) {
        map.set(ip, { count: 1, windowStart: now })
        return true
      }
      entry.count += 1
      return entry.count <= opts.max
    },
    reset(): void {
      map.clear()
    },
  }
}
