// @vitest-environment node
// src/lib/rate-limit.test.ts
// Unit tests for the shared fixed-window rate limiter and trusted-proxy IP
// extraction (W2 + W5 fixes) used by src/routes/oauth/register.ts and
// src/routes/api/collab-token.ts.

import { createServer } from 'node:http'
import { NodeRequest } from 'srvx/node'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createFixedWindowRateLimiter,
  createTokenBucketRateLimiter,
  extractClientIp,
  overflowShardIndex,
  resetSharedEdgeWarning,
} from './rate-limit'
import { PEER_IP_HEADER, stampPeerIp } from './net/proxy'
import type { IncomingMessage } from 'node:http'

/** The address Caddy has on the stack network, listed in TRUSTED_PROXY_IPS. */
const CADDY = '10.89.0.2'

/** A request as the server sees it: <peer> is the TCP peer (srvx puts it on request.ip). */
function fromPeer(peer: string | undefined, xff?: string): Request {
  const request = new Request('http://localhost/', {
    headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
  })
  if (peer !== undefined) Object.defineProperty(request, 'ip', { value: peer })
  return request
}

describe('extractClientIp: a client keyed by an address inside the stack (R6-2)', () => {
  const savedSubnet = process.env.STACK_SUBNET
  const savedTrust = process.env.TRUSTED_PROXY_IPS
  beforeEach(() => {
    process.env.TRUSTED_PROXY_IPS = CADDY
    process.env.STACK_SUBNET = '10.89.0.0/24'
    resetSharedEdgeWarning()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    if (savedSubnet === undefined) delete process.env.STACK_SUBNET
    else process.env.STACK_SUBNET = savedSubnet
    if (savedTrust === undefined) delete process.env.TRUSTED_PROXY_IPS
    else process.env.TRUSTED_PROXY_IPS = savedTrust
  })
  const via = (xff: string) => fromPeer(CADDY, xff)

  it('warns once for the gateway, whatever the number of requests, and still returns the key', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(extractClientIp(via('10.89.0.1'))).toBe('10.89.0.1')
    expect(extractClientIp(via('10.89.0.1'))).toBe('10.89.0.1')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('EDGE_TRUSTED_PROXY')
  })

  it('warns for an edge container that is not the gateway (nginx at .50)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(extractClientIp(via('10.89.0.50'))).toBe('10.89.0.50')
    expect(extractClientIp(via('10.89.0.77'))).toBe('10.89.0.77')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('10.89.0.50')
  })

  it('stays quiet for a real client address, including one just outside the subnet', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(extractClientIp(via('203.0.113.9'))).toBe('203.0.113.9')
    expect(extractClientIp(via('10.89.1.1'))).toBe('10.89.1.1')
    expect(extractClientIp(via('10.88.0.255'))).toBe('10.88.0.255')
    expect(warn).not.toHaveBeenCalled()
  })

  it('stays quiet when no subnet is configured', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    delete process.env.STACK_SUBNET
    extractClientIp(via('10.89.0.1'))
    expect(warn).not.toHaveBeenCalled()
  })

  it('says once that an unusable STACK_SUBNET turns the check off (R7-6)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const bad of ['garbage', '10.89.0.0/99', '10.89.0.0', 'fd00::/64']) {
      process.env.STACK_SUBNET = bad
      resetSharedEdgeWarning()
      extractClientIp(via('10.89.0.1'))
      extractClientIp(via('10.89.0.2'))
    }
    expect(warn).toHaveBeenCalledTimes(4)
    const text = String(warn.mock.calls[0][0])
    expect(text).toContain('STACK_SUBNET')
    expect(text).toContain('check is off')
    expect(text).not.toContain('EDGE_TRUSTED_PROXY')
  })
})

describe('createFixedWindowRateLimiter', () => {
  it('allows requests under the limit', () => {
    const limiter = createFixedWindowRateLimiter({ max: 3, windowMs: 60_000 })
    expect(limiter.check('1.2.3.4')).toBe(true)
    expect(limiter.check('1.2.3.4')).toBe(true)
    expect(limiter.check('1.2.3.4')).toBe(true)
  })

  it('rejects once the limit is exceeded within the window', () => {
    const limiter = createFixedWindowRateLimiter({ max: 3, windowMs: 60_000 })
    limiter.check('5.6.7.8')
    limiter.check('5.6.7.8')
    limiter.check('5.6.7.8')
    expect(limiter.check('5.6.7.8')).toBe(false)
  })

  it('tracks separate IPs independently', () => {
    const limiter = createFixedWindowRateLimiter({ max: 1, windowMs: 60_000 })
    expect(limiter.check('9.9.9.9')).toBe(true)
    expect(limiter.check('9.9.9.9')).toBe(false)
    expect(limiter.check('1.1.1.1')).toBe(true)
  })

  it('reset() clears all tracked windows', () => {
    const limiter = createFixedWindowRateLimiter({ max: 1, windowMs: 60_000 })
    limiter.check('2.2.2.2')
    expect(limiter.check('2.2.2.2')).toBe(false)
    limiter.reset()
    expect(limiter.check('2.2.2.2')).toBe(true)
  })

  describe('bounded memory (audit F4)', () => {
    afterEach(() => vi.useRealTimers())

    it('never holds more than maxKeys keys', () => {
      const limiter = createFixedWindowRateLimiter({
        max: 5,
        windowMs: 60_000,
        maxKeys: 100,
      })
      for (let i = 0; i < 1000; i++) limiter.check(`ip-${i}`)
      expect(limiter.size()).toBeLessThanOrEqual(100)
    })

    it('a blocked key stays blocked after 10,000+ new keys arrive', () => {
      const limiter = createFixedWindowRateLimiter({
        max: 2,
        windowMs: 60_000,
      })
      limiter.check('victim')
      limiter.check('victim')
      expect(limiter.check('victim')).toBe(false)
      for (let i = 0; i < 10_500; i++) limiter.check(`flood-${i}`)
      expect(limiter.check('victim')).toBe(false)
    })

    it('a key at count == max is not evicted by a 10,000+ new-key flood', () => {
      const limiter = createFixedWindowRateLimiter({
        max: 2,
        windowMs: 60_000,
      })
      limiter.check('spent')
      limiter.check('spent') // count 2 == max: budget used up
      for (let i = 0; i < 10_500; i++) limiter.check(`flood-${i}`)
      expect(limiter.check('spent')).toBe(false)
    })

    it('a new legitimate key still gets its own window after under-limit keys fill the map', () => {
      const limiter = createFixedWindowRateLimiter({
        max: 2,
        windowMs: 60_000,
      })
      for (let i = 0; i < 10_000; i++) limiter.check(`attacker-${i}`)
      expect(limiter.size()).toBe(10_000)
      expect(limiter.check('legit')).toBe(true)
      expect(limiter.size()).toBe(10_000)
      // Its own window: hits count against it, not a shared bucket.
      expect(limiter.check('legit')).toBe(true)
      expect(limiter.check('legit')).toBe(false)
      expect(limiter.check('legit-2')).toBe(true)
    })

    it('evicts the least-recently-used unblocked entry, not a recently used one', () => {
      const limiter = createFixedWindowRateLimiter({
        max: 2,
        windowMs: 60_000,
        maxKeys: 3,
      })
      limiter.check('a')
      limiter.check('b')
      limiter.check('c')
      limiter.check('a') // touch: a is now most recently used
      limiter.check('d') // evicts b
      expect(limiter.check('a')).toBe(false) // a kept its count (3 > 2)
      expect(limiter.check('b')).toBe(true) // b was evicted, fresh window
    })

    it('with the map full of blocked keys, new keys land in overflow shards', () => {
      const limiter = createFixedWindowRateLimiter({
        max: 1,
        windowMs: 60_000,
        maxKeys: 4,
      })
      for (const k of ['b1', 'b2', 'b3', 'b4']) {
        limiter.check(k)
        expect(limiter.check(k)).toBe(false)
      }
      expect(limiter.size()).toBe(4)

      const flood = 'flood-0'
      const other = Array.from({ length: 200 }, (_, i) => `other-${i}`).find(
        (k) => overflowShardIndex(k) !== overflowShardIndex(flood),
      )!
      expect(limiter.check(flood)).toBe(true)
      expect(limiter.check(flood)).toBe(false)
      // A key in a different shard is unaffected by the flooded shard.
      expect(limiter.check(other)).toBe(true)
      // Blocked entries were never evicted.
      expect(limiter.check('b1')).toBe(false)
      expect(limiter.size()).toBe(4)
    })

    it('deletes expired windows to make room before using shards', () => {
      vi.useFakeTimers()
      const limiter = createFixedWindowRateLimiter({
        max: 1,
        windowMs: 1000,
        maxKeys: 2,
      })
      limiter.check('x')
      limiter.check('x')
      limiter.check('y')
      limiter.check('y')
      vi.advanceTimersByTime(1500)
      expect(limiter.check('fresh')).toBe(true)
      expect(limiter.size()).toBe(1)
      expect(limiter.check('fresh')).toBe(false)
    })

    it('two addresses in the same IPv6 /64 share one window', () => {
      const limiter = createFixedWindowRateLimiter({ max: 1, windowMs: 60_000 })
      expect(limiter.check('2001:db8:1:2::1')).toBe(true)
      expect(limiter.check('2001:db8:1:2:ffff::9')).toBe(false)
      expect(limiter.check('2001:db8:1:3::1')).toBe(true)
      expect(limiter.size()).toBe(2)
    })

    it('keys IPv4 and non-IP keys unchanged', () => {
      const limiter = createFixedWindowRateLimiter({ max: 1, windowMs: 60_000 })
      expect(limiter.check('1.2.3.4')).toBe(true)
      expect(limiter.check('1.2.3.5')).toBe(true)
      expect(limiter.check('unknown')).toBe(true)
      expect(limiter.check('unknown')).toBe(false)
    })
  })
})

describe('createFixedWindowRateLimiter: memory is bounded', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('drops expired windows once a window has passed', () => {
    vi.useFakeTimers()
    const limiter = createFixedWindowRateLimiter({ max: 1, windowMs: 1000 })
    for (let i = 0; i < 500; i++) limiter.check('k' + i)
    expect(limiter.size()).toBe(500)
    vi.advanceTimersByTime(1500)
    limiter.check('fresh')
    expect(limiter.size()).toBe(1)
  })

  it('keeps a key that is still being hit when idle keys are dropped', () => {
    const limiter = createFixedWindowRateLimiter({
      max: 1,
      windowMs: 60_000,
      maxKeys: 10,
    })
    limiter.check('busy')
    for (let i = 0; i < 9; i++) limiter.check('idle' + i)
    expect(limiter.check('busy')).toBe(false)
    for (let i = 0; i < 5; i++) limiter.check('new' + i)
    expect(limiter.check('busy')).toBe(false)
  })

  it('has a default cap', () => {
    const limiter = createFixedWindowRateLimiter({ max: 1, windowMs: 60_000 })
    for (let i = 0; i < 25_000; i++) limiter.check('k' + i)
    expect(limiter.size()).toBeLessThanOrEqual(10_000)
  })
})

describe('extractClientIp: one IPv6 /64 is one client', () => {
  const saved = process.env.TRUSTED_PROXY_IPS
  beforeEach(() => {
    process.env.TRUSTED_PROXY_IPS = CADDY
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.TRUSTED_PROXY_IPS
    else process.env.TRUSTED_PROXY_IPS = saved
  })
  const inSlash64 = (i: number) =>
    '2001:db8:0:7:' +
    [i + 1, i * 31, i * 7919, 65535 - i]
      .map((n) => (n & 0xffff).toString(16))
      .join(':')

  it('gives 1000 direct addresses of one /64 one bucket, so the limiter stops them', () => {
    const limiter = createFixedWindowRateLimiter({ max: 10, windowMs: 60_000 })
    let allowed = 0
    for (let i = 0; i < 1000; i++) {
      if (limiter.check(extractClientIp(fromPeer(inSlash64(i))))) allowed++
    }
    expect(allowed).toBe(10)
    expect(limiter.size()).toBe(1)
  })

  it('does the same through the trusted proxy', () => {
    const limiter = createFixedWindowRateLimiter({ max: 10, windowMs: 60_000 })
    let allowed = 0
    for (let i = 0; i < 1000; i++) {
      if (limiter.check(extractClientIp(fromPeer(CADDY, inSlash64(i)))))
        allowed++
    }
    expect(allowed).toBe(10)
  })

  it('keeps another /64 and an IPv4 client in their own buckets', () => {
    expect(extractClientIp(fromPeer('2001:db8:0:8::1'))).not.toBe(
      extractClientIp(fromPeer('2001:db8:0:7::1')),
    )
    expect(extractClientIp(fromPeer('::ffff:192.0.2.1'))).toBe('192.0.2.1')
  })
})
describe('extractClientIp: X-Forwarded-For is believed only from a trusted peer', () => {
  const saved = process.env.TRUSTED_PROXY_IPS
  beforeEach(() => {
    process.env.TRUSTED_PROXY_IPS = CADDY
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    if (saved === undefined) delete process.env.TRUSTED_PROXY_IPS
    else process.env.TRUSTED_PROXY_IPS = saved
  })

  it('keys a request through the trusted proxy by the address it wrote', () => {
    expect(extractClientIp(fromPeer(CADDY, '203.0.113.9'))).toBe('203.0.113.9')
  })

  it('keys a direct caller by the address it connected from, whatever it forges', () => {
    expect(extractClientIp(fromPeer('192.168.1.50', '203.0.113.9'))).toBe(
      '192.168.1.50',
    )
    expect(extractClientIp(fromPeer('192.168.1.50', '1.1.1.1, 2.2.2.2'))).toBe(
      '192.168.1.50',
    )
    expect(extractClientIp(fromPeer('::ffff:192.168.1.50', '9.9.9.9'))).toBe(
      '192.168.1.50',
    )
  })

  it('cannot get a fresh bucket by rotating the header from a direct peer', () => {
    const a = extractClientIp(fromPeer('192.168.1.50', '1.1.1.1'))
    const b = extractClientIp(fromPeer('192.168.1.50', '2.2.2.2'))
    expect(a).toBe(b)
  })

  it('gives two direct callers their own buckets', () => {
    expect(extractClientIp(fromPeer('192.168.1.50'))).not.toBe(
      extractClientIp(fromPeer('192.168.1.51')),
    )
  })

  it('is unknown when the runtime exposes no peer', () => {
    expect(extractClientIp(fromPeer(undefined, '203.0.113.9'))).toBe('unknown')
  })

  it('reads past a trusted proxy chain to the first other entry', () => {
    process.env.TRUSTED_PROXY_IPS = `${CADDY}, 10.89.0.0/24`
    expect(
      extractClientIp(fromPeer(CADDY, 'forged, 203.0.113.9, 10.89.0.7')),
    ).toBe('203.0.113.9')
  })

  it('keys by the proxy when the entry that decides is not an address', () => {
    expect(extractClientIp(fromPeer(CADDY, 'not-an-address'))).toBe(CADDY)
  })

  it('does not believe x-real-ip, which a client can set', () => {
    const request = new Request('http://localhost/', {
      headers: { 'x-real-ip': '198.51.100.7' },
    })
    Object.defineProperty(request, 'ip', { value: CADDY })
    expect(extractClientIp(request)).toBe(CADDY)
  })

  it('keys by the proxy when it forwards no X-Forwarded-For', () => {
    expect(extractClientIp(fromPeer(CADDY))).toBe(CADDY)
  })

  it.each([undefined, '', '   ', 'garbage', '10.89.0.2/99'])(
    'trusts nobody when TRUSTED_PROXY_IPS is %j',
    (value) => {
      if (value === undefined) delete process.env.TRUSTED_PROXY_IPS
      else process.env.TRUSTED_PROXY_IPS = value
      expect(extractClientIp(fromPeer(CADDY, '203.0.113.9'))).toBe(CADDY)
    },
  )

  it('ignores the retired TRUST_PROXY hop count', () => {
    delete process.env.TRUSTED_PROXY_IPS
    vi.stubEnv('TRUST_PROXY', '1')
    expect(extractClientIp(fromPeer('192.168.1.50', '203.0.113.9'))).toBe(
      '192.168.1.50',
    )
    expect(extractClientIp(fromPeer(CADDY, '203.0.113.9'))).toBe(CADDY)
  })

  describe('a proxy inside the stack network that is not listed', () => {
    beforeEach(() => {
      process.env.STACK_SUBNET = '10.89.0.0/24'
      resetSharedEdgeWarning()
    })
    afterEach(() => {
      delete process.env.STACK_SUBNET
    })

    it('warns once when a forwarded request arrives from an unlisted address inside the stack', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      process.env.TRUSTED_PROXY_IPS = '10.89.0.99'
      expect(extractClientIp(fromPeer(CADDY, '203.0.113.9'))).toBe(CADDY)
      expect(extractClientIp(fromPeer(CADDY, '203.0.113.8'))).toBe(CADDY)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toContain('TRUSTED_PROXY_IPS')
    })

    it('stays quiet for a stack service that calls the app directly with no X-Forwarded-For', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      expect(extractClientIp(fromPeer('10.89.0.5'))).toBe('10.89.0.5')
      expect(warn).not.toHaveBeenCalled()
    })
  })
})

describe('createFixedWindowRateLimiter: retryAfterSeconds', () => {
  it('counts down to the end of the key window, and is 1 for an unknown key', () => {
    vi.useFakeTimers()
    try {
      const limiter = createFixedWindowRateLimiter({
        max: 1,
        windowMs: 3_600_000,
      })
      expect(limiter.retryAfterSeconds('a')).toBe(1)
      limiter.check('a')
      expect(limiter.retryAfterSeconds('a')).toBe(3600)
      vi.advanceTimersByTime(3_599_500)
      expect(limiter.retryAfterSeconds('a')).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('createTokenBucketRateLimiter (R21-S2)', () => {
  const fresh = () =>
    createTokenBucketRateLimiter({ capacity: 5, refillMs: 180_000 })

  it('lets a burst of capacity through, then refuses', () => {
    const limiter = fresh()
    for (let i = 0; i < 5; i++) expect(limiter.check('a')).toBe(true)
    expect(limiter.check('a')).toBe(false)
    expect(limiter.check('b')).toBe(true)
  })

  it('refills one token per refillMs, so a locked-out key waits at most one refill', () => {
    vi.useFakeTimers()
    try {
      const limiter = fresh()
      for (let i = 0; i < 5; i++) limiter.check('a')
      expect(limiter.check('a')).toBe(false)
      expect(limiter.retryAfterSeconds('a')).toBeLessThanOrEqual(180)
      expect(limiter.retryAfterSeconds('a')).toBeGreaterThan(170)
      vi.advanceTimersByTime(179_000)
      expect(limiter.check('a')).toBe(false)
      vi.advanceTimersByTime(1_500)
      expect(limiter.check('a')).toBe(true)
      expect(limiter.check('a')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a refused check takes no token, so hammering does not extend the wait', () => {
    vi.useFakeTimers()
    try {
      const limiter = fresh()
      for (let i = 0; i < 5; i++) limiter.check('a')
      for (let i = 0; i < 500; i++) limiter.check('a')
      vi.advanceTimersByTime(181_000)
      expect(limiter.check('a')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('never holds more than capacity tokens, and is 1 for an unknown key', () => {
    vi.useFakeTimers()
    try {
      const limiter = fresh()
      expect(limiter.retryAfterSeconds('a')).toBe(1)
      limiter.check('a')
      vi.advanceTimersByTime(10 * 3_600_000)
      for (let i = 0; i < 5; i++) expect(limiter.check('a')).toBe(true)
      expect(limiter.check('a')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('stays bounded: idle keys are swept and the map never passes maxKeys', () => {
    vi.useFakeTimers()
    try {
      const limiter = createTokenBucketRateLimiter({
        capacity: 2,
        refillMs: 1000,
        maxKeys: 50,
      })
      for (let i = 0; i < 500; i++) limiter.check(`k${i}`)
      expect(limiter.size()).toBeLessThanOrEqual(50)
      vi.advanceTimersByTime(10_000)
      limiter.check('later')
      expect(limiter.size()).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('limiters under a clock that steps backwards (R22-1)', () => {
  it('the token bucket never loses tokens and never asks for more than one refill', () => {
    vi.useFakeTimers()
    try {
      const limiter = createTokenBucketRateLimiter({
        capacity: 5,
        refillMs: 180_000,
      })
      limiter.check('a')
      vi.setSystemTime(Date.now() - 3_600_000)
      for (let i = 0; i < 4; i++) expect(limiter.check('a')).toBe(true)
      expect(limiter.check('a')).toBe(false)
      expect(limiter.retryAfterSeconds('a')).toBeLessThanOrEqual(180)
      vi.advanceTimersByTime(181_000)
      expect(limiter.check('a')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a fixed window that starts in the future is over, and Retry-After stays within the window', () => {
    vi.useFakeTimers()
    try {
      const limiter = createFixedWindowRateLimiter({ max: 1, windowMs: 60_000 })
      limiter.check('a')
      expect(limiter.check('a')).toBe(false)
      vi.setSystemTime(Date.now() - 3_600_000)
      expect(limiter.retryAfterSeconds('a')).toBeLessThanOrEqual(60)
      expect(limiter.check('a')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('stampPeerIp', () => {
  // Sends a real request and returns the extractClientIp() verdict on the web
  // Request srvx builds from it, the way the dev server's Nitro layer does.
  async function seenIp(stamp: (req: IncomingMessage) => void) {
    let seen = ''
    const server = createServer((req, res) => {
      stamp(req)
      const webReq = new NodeRequest({ req, res })
      // Entries come from rawHeaders, as when the Request crosses to a worker.
      seen = extractClientIp(
        new Request(webReq.url, { headers: [...webReq.headers] }),
      )
      res.end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as { port: number }
    await fetch(`http://127.0.0.1:${port}/`, {
      headers: { [PEER_IP_HEADER]: '9.9.9.9' },
    })
    server.close()
    return seen
  }

  it('a stamp on req.headers alone does not reach the web Request', async () => {
    const ip = await seenIp((req) => {
      req.headers[PEER_IP_HEADER] = req.socket.remoteAddress ?? ''
    })
    expect(ip).toBe('9.9.9.9')
  })

  it('stampPeerIp gives the web Request the real peer, replacing a forged value', async () => {
    expect(await seenIp((req) => stampPeerIp(req))).toBe('127.0.0.1')
  })
})
