// @vitest-environment node
// src/lib/rate-limit.test.ts
// Unit tests for the shared fixed-window rate limiter and trusted-proxy IP
// extraction (W2 + W5 fixes) used by src/routes/oauth/register.ts and
// src/routes/api/collab-token.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createFixedWindowRateLimiter,
  extractClientIp,
  resetSharedEdgeWarning,
} from './rate-limit'
import { parseTrustedHops } from '@/lib/net/proxy'

describe('extractClientIp: a client keyed by an address inside the stack (R6-2)', () => {
  const savedSubnet = process.env.STACK_SUBNET
  const savedTrust = process.env.TRUST_PROXY
  beforeEach(() => {
    process.env.TRUST_PROXY = '1'
    process.env.STACK_SUBNET = '10.89.0.0/24'
    resetSharedEdgeWarning()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    if (savedSubnet === undefined) delete process.env.STACK_SUBNET
    else process.env.STACK_SUBNET = savedSubnet
    if (savedTrust === undefined) delete process.env.TRUST_PROXY
    else process.env.TRUST_PROXY = savedTrust
  })
  const via = (xff: string) =>
    new Request('http://localhost/', { headers: { 'x-forwarded-for': xff } })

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
})

const savedTrustProxy = process.env.TRUST_PROXY
beforeEach(() => {
  process.env.TRUST_PROXY = '1'
})
afterEach(() => {
  if (savedTrustProxy === undefined) delete process.env.TRUST_PROXY
  else process.env.TRUST_PROXY = savedTrustProxy
})

describe('extractClientIp: trusted-proxy last-hop extraction (W2 fix)', () => {
  it('uses the LAST X-Forwarded-For hop, not the first (spoof resistance)', () => {
    const request = new Request('http://localhost/', {
      headers: {
        // Attacker-controlled first hop, real-proxy-appended last hop.
        'x-forwarded-for': 'attacker-spoofed-value, 203.0.113.9',
      },
    })
    expect(extractClientIp(request)).toBe('203.0.113.9')
  })

  it('an attacker cannot get a fresh rate-limit bucket by rotating the first XFF hop', () => {
    const request1 = new Request('http://localhost/', {
      headers: { 'x-forwarded-for': 'fake-1, 203.0.113.9' },
    })
    const request2 = new Request('http://localhost/', {
      headers: { 'x-forwarded-for': 'fake-2, 203.0.113.9' },
    })
    expect(extractClientIp(request1)).toBe(extractClientIp(request2))
  })

  it('handles a single-hop X-Forwarded-For value', () => {
    const request = new Request('http://localhost/', {
      headers: { 'x-forwarded-for': '203.0.113.9' },
    })
    expect(extractClientIp(request)).toBe('203.0.113.9')
  })

  it('trims whitespace around hops', () => {
    const request = new Request('http://localhost/', {
      headers: { 'x-forwarded-for': ' fake-1 ,  203.0.113.9  ' },
    })
    expect(extractClientIp(request)).toBe('203.0.113.9')
  })

  it('does not believe x-real-ip, which a client can set', () => {
    const request = new Request('http://localhost/', {
      headers: { 'x-real-ip': '198.51.100.7' },
    })
    expect(extractClientIp(request)).toBe('unknown')
  })

  it('falls back to "unknown" when neither header is present', () => {
    const request = new Request('http://localhost/')
    expect(extractClientIp(request)).toBe('unknown')
  })
})

describe('extractClientIp: TRUST_PROXY gate (S15)', () => {
  const forged = () =>
    new Request('http://localhost/', {
      headers: { 'x-forwarded-for': 'forged-1', 'x-real-ip': 'forged-2' },
    })

  it('ignores X-Forwarded-For and X-Real-IP when TRUST_PROXY is unset', () => {
    delete process.env.TRUST_PROXY
    expect(extractClientIp(forged())).toBe('unknown')
  })

  it.each([
    '',
    '0',
    'false',
    'FALSE',
    'off',
    'no',
    'disabled',
    'yes',
    '-1',
    '1.5',
    'abc',
  ])('ignores the headers when TRUST_PROXY is %j', (value) => {
    process.env.TRUST_PROXY = value
    expect(extractClientIp(forged())).toBe('unknown')
  })

  it('honours the last hop when TRUST_PROXY is set', () => {
    process.env.TRUST_PROXY = '1'
    expect(extractClientIp(forged())).toBe('forged-1')
  })
})

describe('TRUST_PROXY hop count (N7, S-1)', () => {
  it.each([
    ['1', 1],
    ['true', 1],
    ['TRUE', 1],
    ['2', 2],
    [' 3 ', 3],
    ['0', 0],
    ['off', 0],
    ['no', 0],
    ['disabled', 0],
    ['-2', 0],
    ['2x', 0],
    [undefined, 0],
  ])('parses %j as %i hops', (value, hops) => {
    expect(parseTrustedHops(value)).toBe(hops)
  })

  const request = (xff: string) =>
    new Request('http://localhost/', { headers: { 'x-forwarded-for': xff } })

  it('picks the Nth entry from the right for N hops', () => {
    process.env.TRUST_PROXY = '2'
    expect(extractClientIp(request('forged, 203.0.113.9, 10.0.0.2'))).toBe(
      '203.0.113.9',
    )
  })

  it('two clients behind a proxy chain get distinct buckets with the right hop count', () => {
    process.env.TRUST_PROXY = '2'
    const a = extractClientIp(request('203.0.113.1, 172.18.0.1'))
    const b = extractClientIp(request('203.0.113.2, 172.18.0.1'))
    expect(a).not.toBe(b)
  })

  it('with one hop configured but two proxies, every client shares the gateway bucket', () => {
    process.env.TRUST_PROXY = '1'
    const a = extractClientIp(request('203.0.113.1, 172.18.0.1'))
    const b = extractClientIp(request('203.0.113.2, 172.18.0.1'))
    expect(a).toBe(b)
  })

  it('is unknown when the chain is shorter than the trusted hops', () => {
    process.env.TRUST_PROXY = '3'
    expect(extractClientIp(request('203.0.113.9'))).toBe('unknown')
  })

  it('is unknown with no X-Forwarded-For at all', () => {
    process.env.TRUST_PROXY = '1'
    expect(extractClientIp(new Request('http://localhost/'))).toBe('unknown')
  })
})
