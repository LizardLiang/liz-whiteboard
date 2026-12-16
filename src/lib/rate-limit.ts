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

// EDGE_GATEWAY_ADDR is the address the deployment's edge reaches the proxy
// from (the compose network gateway). A client keyed by it means the proxy did
// not recognise the edge, so every client shares one bucket; say so once.
function warnWhenKeyIsEdgeAddress(ip: string): void {
  const edge = (process.env.EDGE_GATEWAY_ADDR ?? '').trim()
  if (!edge || ip !== edge || warnedSharedEdgeAddress) return
  warnedSharedEdgeAddress = true
  console.warn(
    `[rate-limit] a client is keyed by ${edge}, the address of the edge. ` +
      'If real users reach this app through the edge, they all share one ' +
      'rate-limit bucket: set EDGE_TRUSTED_PROXY on the proxy service to the ' +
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
  warnWhenKeyIsEdgeAddress(ip)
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
