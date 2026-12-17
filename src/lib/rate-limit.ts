// src/lib/rate-limit.ts
// Shared per-IP fixed-window rate limiter + trusted-proxy client-IP
// extraction. Used by every route with a per-IP limit (oauth register,
// collab-token, the JWT API routes, attachment upload).
//
// X-Forwarded-For is believed only when the TCP peer that sent the request is
// listed in TRUSTED_PROXY_IPS (exact addresses and CIDR ranges; see
// net/proxy.ts). Read from the right, past every entry that is itself a trusted
// proxy, the first other entry is the client the outermost trusted proxy saw;
// everything left of it is client-supplied. From any other peer the header is
// ignored and the caller is keyed by the address it connected from (the key
// "unknown" only when the runtime exposes no peer): a client that reaches the
// app directly (a published app port, a LAN address, `docker run -p 3000:3000`)
// cannot get a fresh bucket by forging the header. An IPv6 client is keyed by
// its /64, an IPv4 or IPv4-mapped client by its address (net/proxy.ts clientKey).
// Without TRUSTED_PROXY_IPS no peer is trusted, so every client behind a proxy
// is keyed by the proxy's own address and all of them share one bucket: set it
// whenever a proxy fronts the app.
//
// This is the only place a client IP is derived.

import { ipv4ToInt } from '@/lib/net/ipv4'
import { clientKey, requestPeer, trustedClientIp } from '@/lib/net/proxy'

let warnedSharedEdgeAddress = false
let warnedUnusableSubnet = false

/** Test seam: lets the one-time warnings fire again. */
export function resetSharedEdgeWarning(): void {
  warnedSharedEdgeAddress = false
  warnedUnusableSubnet = false
}

/** The subnet's first address and mask, or null when it is not `a.b.c.d/n`. */
function parseSubnet(subnet: string): { start: number; mask: number } | null {
  const [base, bits, ...rest] = subnet.trim().split('/')
  const start = ipv4ToInt(base)
  if (rest.length > 0 || start === null || !/^\d{1,2}$/.test(bits)) {
    return null
  }
  const prefix = Number(bits)
  if (prefix > 32) return null
  return { start, mask: prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0 }
}

// STACK_SUBNET is the compose network the app and the proxy share. A real
// client never has an address inside it, so a key inside it means a proxy hop
// was not recognised as trusted (the edge's own address ended up as the client)
// and every client behind it shares one bucket. This holds for any edge
// topology, so it is checked here instead of listing the topologies; say so once.
function warnWhenKeyIsInsideStack(ip: string): void {
  if (warnedSharedEdgeAddress) return
  const subnet = (process.env.STACK_SUBNET ?? '').trim()
  if (!subnet) return
  const range = parseSubnet(subnet)
  if (!range) {
    if (warnedUnusableSubnet) return
    warnedUnusableSubnet = true
    console.warn(
      `[rate-limit] STACK_SUBNET "${subnet}" is not an IPv4 subnet such as ` +
        '10.231.9.0/24, so the shared-edge-address check is off.',
    )
    return
  }
  const address = ipv4ToInt(ip)
  if (
    address === null ||
    (address & range.mask) >>> 0 !== (range.start & range.mask) >>> 0
  ) {
    return
  }
  warnedSharedEdgeAddress = true
  console.warn(
    `[rate-limit] a client is keyed by ${ip}, an address inside the stack ` +
      `network ${subnet}. Real users have no such address: a proxy hop was ` +
      'not recognised as trusted, so every user behind it shares one ' +
      'rate-limit bucket. Set EDGE_TRUSTED_PROXY on the proxy service to the ' +
      'address the edge connects from (see the liz-whiteboard-mcp README, ' +
      '"Edge nginx"), and TRUSTED_PROXY_IPS on the app to the address of the ' +
      'proxy that talks to it. ' +
      'Ignore this when you are testing from the host.',
  )
}

export function extractClientIp(request: Request): string {
  const peer = requestPeer(request)
  const forwarded = request.headers.get('x-forwarded-for')
  const ip = trustedClientIp(forwarded, peer, process.env.TRUSTED_PROXY_IPS)
  if (ip !== null) {
    warnWhenKeyIsInsideStack(ip)
    return ip
  }
  // Not a trusted proxy: the caller is keyed by the address it connected from,
  // whatever it wrote in the header.
  const key = clientKey(peer)
  if (key === null) return 'unknown'
  if (forwarded !== null) warnWhenKeyIsInsideStack(key)
  return key
}

interface RateLimitEntry {
  count: number
  windowStart: number
}

export interface RateLimiter {
  /** Returns true if `ip` is within the configured limit, false if it exceeds it. */
  check: (ip: string) => boolean
  /** Whole seconds until `ip` may pass again (at least 1); 1 when it is not limited. */
  retryAfterSeconds: (ip: string) => number
  /** Clears all tracked windows. For tests only. */
  reset: () => void
  /** Number of keys held. */
  size: () => number
}

/** Most keys one limiter holds before it drops the oldest. */
const DEFAULT_MAX_KEYS = 10_000

/**
 * Create an in-process fixed-window rate limiter (resets on restart).
 * Each call to check() with the same `ip` within `windowMs` of the first
 * call increments a counter; once the counter exceeds `max`, check()
 * returns false until the window rolls over.
 *
 * Memory is bounded: expired windows are swept at most once per window, and the
 * map never holds more than `maxKeys` keys (the oldest is dropped for a new
 * one), so a client that invents keys cannot grow it without limit.
 */
export function createFixedWindowRateLimiter(opts: {
  max: number
  windowMs: number
  maxKeys?: number
}): RateLimiter {
  const map = new Map<string, RateLimitEntry>()
  const maxKeys = opts.maxKeys ?? DEFAULT_MAX_KEYS
  let lastSweep = Date.now()

  // A clock stepped backwards puts windowStart in the future; treat that window as over.
  function windowOver(entry: RateLimitEntry, now: number): boolean {
    const elapsed = now - entry.windowStart
    return elapsed < 0 || elapsed >= opts.windowMs
  }

  function sweep(now: number): void {
    lastSweep = now
    for (const [key, entry] of map) {
      if (windowOver(entry, now)) map.delete(key)
    }
  }

  return {
    check(ip: string): boolean {
      const now = Date.now()
      const entry = map.get(ip)
      if (!entry || windowOver(entry, now)) {
        if (now - lastSweep >= opts.windowMs) sweep(now)
        map.delete(ip)
        if (map.size >= maxKeys) {
          const oldest = map.keys().next()
          if (!oldest.done) map.delete(oldest.value)
        }
        map.set(ip, { count: 1, windowStart: now })
        return true
      }
      entry.count += 1
      // A key that is active stays young, so a flood of new keys drops idle ones first.
      map.delete(ip)
      map.set(ip, entry)
      return entry.count <= opts.max
    },
    retryAfterSeconds(ip: string): number {
      const entry = map.get(ip)
      if (!entry) return 1
      const left = entry.windowStart + opts.windowMs - Date.now()
      return Math.min(
        Math.ceil(opts.windowMs / 1000),
        Math.max(1, Math.ceil(left / 1000)),
      )
    },
    reset(): void {
      map.clear()
    },
    size(): number {
      return map.size
    },
  }
}

interface BucketEntry {
  tokens: number
  updatedAt: number
}

/**
 * Create an in-process token-bucket rate limiter (resets on restart). A key
 * starts with `capacity` tokens; each check() takes one and a refused check takes
 * none. Tokens come back one per `refillMs`, up to `capacity`, so a key that
 * used its burst waits at most `refillMs` for the next pass, never a whole
 * window.
 *
 * Memory is bounded like the fixed-window limiter's: a full bucket is the same as
 * no bucket, so those are swept at most once per full refill, and the map never
 * holds more than `maxKeys` keys (the oldest is dropped for a new one).
 */
export function createTokenBucketRateLimiter(opts: {
  capacity: number
  refillMs: number
  maxKeys?: number
}): RateLimiter {
  const map = new Map<string, BucketEntry>()
  const maxKeys = opts.maxKeys ?? DEFAULT_MAX_KEYS
  const fullAfterMs = opts.capacity * opts.refillMs
  let lastSweep = Date.now()

  function tokensAt(entry: BucketEntry, now: number): number {
    return Math.min(
      opts.capacity,
      entry.tokens + Math.max(0, now - entry.updatedAt) / opts.refillMs,
    )
  }

  function sweep(now: number): void {
    lastSweep = now
    for (const [key, entry] of map) {
      if (tokensAt(entry, now) >= opts.capacity) map.delete(key)
    }
  }

  return {
    check(key: string): boolean {
      const now = Date.now()
      if (now - lastSweep >= fullAfterMs) sweep(now)
      const entry = map.get(key)
      const tokens = entry ? tokensAt(entry, now) : opts.capacity
      if (!entry && map.size >= maxKeys) {
        const oldest = map.keys().next()
        if (!oldest.done) map.delete(oldest.value)
      }
      // A key that is active stays young, so a flood of new keys drops idle ones first.
      map.delete(key)
      if (tokens < 1) {
        map.set(key, { tokens, updatedAt: now })
        return false
      }
      map.set(key, { tokens: tokens - 1, updatedAt: now })
      return true
    },
    retryAfterSeconds(key: string): number {
      const entry = map.get(key)
      if (!entry) return 1
      const missing = 1 - tokensAt(entry, Date.now())
      return Math.min(
        Math.ceil(opts.refillMs / 1000),
        Math.max(1, Math.ceil((missing * opts.refillMs) / 1000)),
      )
    },
    reset(): void {
      map.clear()
    },
    size(): number {
      return map.size
    },
  }
}
