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
import {
  clientKey,
  parseAddress,
  requestPeer,
  trustedClientIp,
} from '@/lib/net/proxy'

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

/** Default cap on tracked keys per limiter, sized well above normal traffic. */
export const RATE_LIMIT_MAX_KEYS = 10_000

/** Overflow shards used when no tracked key may be evicted. */
export const RATE_LIMIT_OVERFLOW_SHARDS = 64

/** Entries examined from the least-recently-used end per new key at the cap. */
const EVICTION_SCAN_LIMIT = 256

/**
 * Collapse an IPv6 address to its /64 prefix so one host (which controls a
 * whole /64) cannot mint unlimited keys. IPv4, IPv4-mapped IPv6 and any
 * non-address key (an email, 'unknown') are returned unchanged.
 */
export function normalizeRateLimitKey(key: string): string {
  const value = key.includes(':') ? parseAddress(key) : null
  if (value === null || value >> 32n === 0xffffn) return key
  return `v6/64:${(value >> 64n).toString(16)}`
}

/** Stable shard index (FNV-1a) for a normalized key. */
export function overflowShardIndex(key: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0) % RATE_LIMIT_OVERFLOW_SHARDS
}

/**
 * Create an in-process fixed-window rate limiter (resets on restart).
 * Each call to check() with the same key within `windowMs` of the first
 * call increments a counter; once the counter exceeds `max`, check()
 * returns false until the window rolls over. IPv6 keys share a window per /64.
 *
 * Memory is bounded: expired windows are swept at most once per window, and the
 * map never holds more than `maxKeys` keys. Entries are re-inserted on every
 * touch, so Map order is least-recently-used first. For a new key at the cap, a
 * bounded scan from the LRU end deletes expired windows and picks the first live
 * entry with count === 1 (and below max) to evict. An entry with count >= 2 is
 * never evicted before its window ends, so a flood of new keys cannot reset a
 * key that has spent budget. If no entry may go, the key falls into one of 64
 * overflow shards that each apply the normal max and window.
 */
export function createFixedWindowRateLimiter(opts: {
  max: number
  windowMs: number
  maxKeys?: number
}): RateLimiter {
  const map = new Map<string, RateLimitEntry>()
  const maxKeys = opts.maxKeys ?? RATE_LIMIT_MAX_KEYS
  const shards: Array<RateLimitEntry | null> = new Array<RateLimitEntry | null>(
    RATE_LIMIT_OVERFLOW_SHARDS,
  ).fill(null)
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

  /** Free one slot. Returns false when no entry may be evicted. */
  function makeRoom(now: number): boolean {
    let candidate: string | null = null
    let scanned = 0
    for (const [key, entry] of map) {
      if (scanned++ >= EVICTION_SCAN_LIMIT) break
      if (windowOver(entry, now)) {
        map.delete(key)
      } else if (candidate === null && entry.count === 1 && opts.max > 1) {
        candidate = key
      }
    }
    if (map.size < maxKeys) return true
    if (candidate === null) return false
    map.delete(candidate)
    return true
  }

  function checkShard(key: string, now: number): boolean {
    const i = overflowShardIndex(key)
    const shard = shards[i]
    if (!shard || windowOver(shard, now)) {
      shards[i] = { count: 1, windowStart: now }
      return true
    }
    shard.count += 1
    return shard.count <= opts.max
  }

  return {
    check(rawKey: string): boolean {
      const key = normalizeRateLimitKey(rawKey)
      const now = Date.now()
      const entry = map.get(key)
      if (!entry || windowOver(entry, now)) {
        if (now - lastSweep >= opts.windowMs) sweep(now)
        map.delete(key)
        if (map.size >= maxKeys && !makeRoom(now)) return checkShard(key, now)
        map.set(key, { count: 1, windowStart: now })
        return true
      }
      map.delete(key)
      entry.count += 1
      map.set(key, entry)
      return entry.count <= opts.max
    },
    retryAfterSeconds(rawKey: string): number {
      const key = normalizeRateLimitKey(rawKey)
      const entry = map.get(key) ?? shards[overflowShardIndex(key)]
      if (!entry) return 1
      const left = entry.windowStart + opts.windowMs - Date.now()
      return Math.min(
        Math.ceil(opts.windowMs / 1000),
        Math.max(1, Math.ceil(left / 1000)),
      )
    },
    reset(): void {
      map.clear()
      shards.fill(null)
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
 * holds more than `maxKeys` keys. A bucket that has spent more than one token is
 * never evicted; when no bucket may go, a new key shares one of 64 overflow
 * buckets.
 */
export function createTokenBucketRateLimiter(opts: {
  capacity: number
  refillMs: number
  maxKeys?: number
}): RateLimiter {
  const map = new Map<string, BucketEntry>()
  const shards = new Map<number, BucketEntry>()
  const maxKeys = opts.maxKeys ?? RATE_LIMIT_MAX_KEYS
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

  /** Free one slot. Returns false when no bucket may be evicted. */
  function makeRoom(now: number): boolean {
    let scanned = 0
    for (const [key, entry] of map) {
      if (scanned++ >= EVICTION_SCAN_LIMIT) break
      const tokens = tokensAt(entry, now)
      if (opts.capacity > 1 && tokens >= opts.capacity - 1) {
        map.delete(key)
        return true
      }
    }
    return false
  }

  /** The bucket that answers for a key: its own, or the overflow one it shares. */
  function entryOf(key: string): BucketEntry | undefined {
    return map.get(key) ?? shards.get(overflowShardIndex(key))
  }

  return {
    check(rawKey: string): boolean {
      const key = normalizeRateLimitKey(rawKey)
      const now = Date.now()
      if (now - lastSweep >= fullAfterMs) sweep(now)
      const own = map.get(key)
      const shared = !own && map.size >= maxKeys && !makeRoom(now)
      const shard = overflowShardIndex(key)
      const entry = shared ? shards.get(shard) : own
      const tokens = entry ? tokensAt(entry, now) : opts.capacity
      const passed = tokens >= 1
      const next = { tokens: passed ? tokens - 1 : tokens, updatedAt: now }
      if (shared) {
        shards.set(shard, next)
      } else {
        // Re-inserted, so Map order stays least-recently-used first.
        map.delete(key)
        map.set(key, next)
      }
      return passed
    },
    retryAfterSeconds(rawKey: string): number {
      const entry = entryOf(normalizeRateLimitKey(rawKey))
      if (!entry) return 1
      const missing = 1 - tokensAt(entry, Date.now())
      return Math.min(
        Math.ceil(opts.refillMs / 1000),
        Math.max(1, Math.ceil((missing * opts.refillMs) / 1000)),
      )
    },
    reset(): void {
      map.clear()
      shards.clear()
    },
    size(): number {
      return map.size
    },
  }
}
