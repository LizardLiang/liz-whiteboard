// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  assertTrustedProxyConfig,
  isTrustedPeer,
  parseAddress,
  parseTrustedProxies,
  peerKey,
  requestPeer,
  trustedClientIp,
  trustedForwardedProto,
} from './proxy'

describe('parseAddress', () => {
  it('reads IPv4 and the IPv4-mapped IPv6 spellings as one number', () => {
    const v4 = parseAddress('10.89.0.2')
    expect(v4).not.toBeNull()
    expect(parseAddress('::ffff:10.89.0.2')).toBe(v4)
    expect(parseAddress('::FFFF:0a59:0002')).toBe(v4)
    expect(parseAddress('0:0:0:0:0:ffff:10.89.0.2')).toBe(v4)
  })

  it('reads IPv6 with :: , brackets and a zone', () => {
    expect(parseAddress('::1')).toBe(1n)
    expect(parseAddress('[::1]')).toBe(1n)
    expect(parseAddress('::1%eth0')).toBe(1n)
    expect(parseAddress('fd00::2')).toBe(0xfd00n * (1n << 112n) + 2n)
    expect(parseAddress('1:2:3:4:5:6:7:8')).toBe(
      0x00010002000300040005000600070008n,
    )
    expect(parseAddress('::')).toBe(0n)
  })

  it.each([
    '',
    'unknown',
    'forged-1',
    '10.89.0',
    '10.89.0.256',
    '10.89.0.1.1',
    '01.2.3.99999',
    '1::2::3',
    ':::',
    '1:2:3:4:5:6:7:8:9',
    '1:2:3:4:5:6:7',
    'g::1',
    '::ffff:1.2.3',
    '12345::1',
  ])('rejects %j', (text) => {
    expect(parseAddress(text)).toBeNull()
  })
})

describe('parseTrustedProxies', () => {
  it('reads addresses and CIDR ranges separated by commas or spaces', () => {
    const { proxies, invalid } = parseTrustedProxies(
      '10.89.0.2, 192.168.0.0/16 fd00::/8,::1',
    )
    expect(proxies).toHaveLength(4)
    expect(invalid).toEqual([])
  })

  it('reports entries that are not an address or a range, and /0 which trusts everyone', () => {
    expect(
      parseTrustedProxies(
        '10.89.0.2, nope, 10.0.0.0/33, 0.0.0.0/0, ::/0, 1.2.3.4/x',
      ).invalid,
    ).toEqual(['nope', '10.0.0.0/33', '0.0.0.0/0', '::/0', '1.2.3.4/x'])
  })

  it('is empty for an unset or blank value', () => {
    expect(parseTrustedProxies(undefined)).toEqual({ proxies: [], invalid: [] })
    expect(parseTrustedProxies('  ')).toEqual({ proxies: [], invalid: [] })
  })
})

describe('isTrustedPeer', () => {
  it('matches an exact IPv4 address and nothing near it', () => {
    expect(isTrustedPeer('10.89.0.2', '10.89.0.2')).toBe(true)
    expect(isTrustedPeer('10.89.0.3', '10.89.0.2')).toBe(false)
    expect(isTrustedPeer('10.89.0.1', '10.89.0.2')).toBe(false)
  })

  it('matches a CIDR range on its edges', () => {
    expect(isTrustedPeer('10.89.0.0', '10.89.0.0/24')).toBe(true)
    expect(isTrustedPeer('10.89.0.255', '10.89.0.0/24')).toBe(true)
    expect(isTrustedPeer('10.89.1.0', '10.89.0.0/24')).toBe(false)
    expect(isTrustedPeer('10.88.255.255', '10.89.0.0/24')).toBe(false)
    expect(isTrustedPeer('10.89.0.7', '10.89.0.7/32')).toBe(true)
    expect(isTrustedPeer('10.89.0.8', '10.89.0.7/32')).toBe(false)
    expect(isTrustedPeer('10.200.3.4', '10.0.0.0/8')).toBe(true)
  })

  it('matches IPv6 addresses and prefixes', () => {
    expect(isTrustedPeer('fd00::2', 'fd00::2')).toBe(true)
    expect(isTrustedPeer('FD00:0:0:0:0:0:0:2', 'fd00::2')).toBe(true)
    expect(isTrustedPeer('fd00::3', 'fd00::2')).toBe(false)
    expect(isTrustedPeer('fd00:0:0:1::5', 'fd00::/64')).toBe(false)
    expect(isTrustedPeer('fd00::ffff:ffff:ffff:ffff', 'fd00::/64')).toBe(true)
    expect(isTrustedPeer('fd00::1', 'fd00::/8')).toBe(true)
    expect(isTrustedPeer('fe80::1%eth0', 'fe80::1')).toBe(true)
  })

  it('treats an IPv4-mapped IPv6 peer as its IPv4 address', () => {
    expect(isTrustedPeer('::ffff:10.89.0.2', '10.89.0.2')).toBe(true)
    expect(isTrustedPeer('::ffff:10.89.0.3', '10.89.0.2')).toBe(false)
    expect(isTrustedPeer('::ffff:10.89.0.77', '10.89.0.0/24')).toBe(true)
    expect(isTrustedPeer('::ffff:10.90.0.77', '10.89.0.0/24')).toBe(false)
    expect(isTrustedPeer('10.89.0.2', '::ffff:10.89.0.2')).toBe(true)
  })

  it('does not let an IPv4 rule match an unrelated IPv6 peer', () => {
    expect(isTrustedPeer('::a59:2', '10.89.0.2')).toBe(false)
    expect(isTrustedPeer('::1', '127.0.0.1')).toBe(false)
  })

  it('trusts nobody for a missing peer, an unreadable peer or no list', () => {
    expect(isTrustedPeer(undefined, '10.89.0.2')).toBe(false)
    expect(isTrustedPeer(null, '10.89.0.2')).toBe(false)
    expect(isTrustedPeer('', '10.89.0.2')).toBe(false)
    expect(isTrustedPeer('not-an-ip', '10.89.0.2')).toBe(false)
    expect(isTrustedPeer('10.89.0.2', undefined)).toBe(false)
    expect(isTrustedPeer('10.89.0.2', '')).toBe(false)
    expect(isTrustedPeer('10.89.0.2', 'garbage')).toBe(false)
  })
})

describe('trustedClientIp', () => {
  const caddy = '10.89.0.2'

  it('is the entry the trusted peer wrote', () => {
    expect(trustedClientIp('203.0.113.9', caddy, caddy)).toBe('203.0.113.9')
  })

  it('is null from a peer that is not listed, whatever the header says', () => {
    expect(trustedClientIp('203.0.113.9', '192.168.1.50', caddy)).toBeNull()
    expect(trustedClientIp('203.0.113.9', undefined, caddy)).toBeNull()
    expect(trustedClientIp('203.0.113.9', caddy, undefined)).toBeNull()
  })

  it('reads from the right past trusted entries and ignores the client-written left side', () => {
    const list = '10.89.0.2, 10.89.0.9'
    expect(
      trustedClientIp('1.1.1.1, 203.0.113.9, 10.89.0.9', caddy, list),
    ).toBe('203.0.113.9')
    expect(trustedClientIp('1.1.1.1, 203.0.113.9', caddy, list)).toBe(
      '203.0.113.9',
    )
  })

  it('is the left-most entry when every entry is a trusted proxy', () => {
    expect(trustedClientIp('10.89.0.9, 10.89.0.2', caddy, '10.89.0.0/24')).toBe(
      '10.89.0.9',
    )
  })

  it('is null for an empty header or one whose deciding entry is not an address', () => {
    expect(trustedClientIp('', caddy, caddy)).toBeNull()
    expect(trustedClientIp(null, caddy, caddy)).toBeNull()
    expect(trustedClientIp('203.0.113.9, junk', caddy, caddy)).toBeNull()
  })

  it('accepts an IPv6 client behind a v4-mapped peer', () => {
    expect(trustedClientIp('2001:db8::7', '::ffff:10.89.0.2', caddy)).toBe(
      '2001:db8::7',
    )
  })
})

describe('trustedForwardedProto', () => {
  it('is the right-most entry from a trusted peer, null from any other', () => {
    expect(trustedForwardedProto('http, https', '10.89.0.2', '10.89.0.2')).toBe(
      'https',
    )
    expect(
      trustedForwardedProto('https', '192.168.1.50', '10.89.0.2'),
    ).toBeNull()
    expect(trustedForwardedProto('', '10.89.0.2', '10.89.0.2')).toBeNull()
  })
})

describe('peerKey', () => {
  it('is the peer address, IPv4-mapped IPv6 read as IPv4, a zone dropped', () => {
    expect(peerKey('192.168.1.50')).toBe('192.168.1.50')
    expect(peerKey('::ffff:192.168.1.50')).toBe('192.168.1.50')
    expect(peerKey('FE80::1%eth0')).toBe('fe80::1')
    expect(peerKey('2001:DB8::7')).toBe('2001:db8::7')
  })

  it('is null when there is no peer', () => {
    expect(peerKey(undefined)).toBeNull()
    expect(peerKey(null)).toBeNull()
    expect(peerKey('')).toBeNull()
  })
})

describe('requestPeer', () => {
  it('reads the address the runtime put on the request', () => {
    const request = new Request('http://app/')
    expect(requestPeer(request)).toBeNull()
    Object.defineProperty(request, 'ip', { value: '10.89.0.2' })
    expect(requestPeer(request)).toBe('10.89.0.2')
  })

  it('falls back to the node socket of a runtime request', () => {
    const request = new Request('http://app/')
    Object.defineProperty(request, 'runtime', {
      value: {
        node: { req: { socket: { remoteAddress: '::ffff:10.89.0.2' } } },
      },
    })
    expect(requestPeer(request)).toBe('::ffff:10.89.0.2')
  })
})

describe('assertTrustedProxyConfig', () => {
  const prod = { NODE_ENV: 'production' }

  it('passes with no proxy settings and with a valid list', () => {
    expect(() => assertTrustedProxyConfig(prod)).not.toThrow()
    expect(() =>
      assertTrustedProxyConfig({ ...prod, TRUSTED_PROXY_IPS: '10.89.0.2' }),
    ).not.toThrow()
  })

  it('refuses an entry that is not an address or a range, naming it', () => {
    expect(() =>
      assertTrustedProxyConfig({ TRUSTED_PROXY_IPS: '10.89.0.2, caddy' }),
    ).toThrow(/"caddy"/)
    expect(() =>
      assertTrustedProxyConfig({ TRUSTED_PROXY_IPS: '0.0.0.0/0' }),
    ).toThrow(/trusts everyone/)
  })

  it.each(['1', 'true', 'TRUE', '2', ' 3 '])(
    'refuses TRUST_PROXY=%j in production and says what replaced it',
    (value) => {
      expect(() =>
        assertTrustedProxyConfig({ ...prod, TRUST_PROXY: value }),
      ).toThrow(/TRUSTED_PROXY_IPS/)
      expect(() =>
        assertTrustedProxyConfig({
          ...prod,
          TRUST_PROXY: value,
          TRUSTED_PROXY_IPS: '10.89.0.2',
        }),
      ).toThrow(/TRUST_PROXY/)
    },
  )

  it.each(['', '0', 'false', 'off', 'no'])(
    'accepts TRUST_PROXY=%j (it never trusted anyone)',
    (value) => {
      expect(() =>
        assertTrustedProxyConfig({ ...prod, TRUST_PROXY: value }),
      ).not.toThrow()
    },
  )

  it('does not refuse TRUST_PROXY outside production, where it is ignored', () => {
    expect(() => assertTrustedProxyConfig({ TRUST_PROXY: '1' })).not.toThrow()
  })
})
