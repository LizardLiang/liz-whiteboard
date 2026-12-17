// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  assertTrustedProxyConfig,
  clientKey,
  isLocalKey,
  isTrustedPeer,
  networkKey,
  parseAddress,
  parseTrustedProxies,
  requestPeer,
  trustedClientIp,
  trustedForwardedProto,
  trustedProxyWarnings,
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
      '10.89.0.2, 192.168.0.0/16 fd00::/32,::1',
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
    expect(isTrustedPeer('fd00::1', 'fd00::/32')).toBe(true)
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
      '2001:db8:0:0::/64',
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

describe('clientKey', () => {
  it('is the address of an IPv4 or IPv4-mapped client, the /64 of an IPv6 one', () => {
    expect(clientKey('192.168.1.50')).toBe('192.168.1.50')
    expect(clientKey('::ffff:192.168.1.50')).toBe('192.168.1.50')
    expect(clientKey('::FFFF:c0a8:0132')).toBe('192.168.1.50')
    expect(clientKey('FE80::1%eth0')).toBe('fe80:0:0:0::/64')
    expect(clientKey('[2001:DB8::7]')).toBe('2001:db8:0:0::/64')
  })

  it('gives every address of one /64 the same key and another /64 another', () => {
    const keys = new Set<string | null>()
    for (let i = 0; i < 1000; i++) {
      const tail = [
        i + 1,
        (i * 31) & 0xffff,
        (i * 7919) & 0xffff,
        65535 - i,
      ].map((n) => n.toString(16))
      keys.add(clientKey('2001:db8:0:1:' + tail.join(':')))
    }
    expect([...keys]).toEqual(['2001:db8:0:1::/64'])
    expect(clientKey('2001:db8:0:2::1')).not.toBe(clientKey('2001:db8:0:1::1'))
  })

  it('keeps the text of something that is not an address, and is null for none', () => {
    expect(clientKey('Unknown')).toBe('unknown')
    expect(clientKey(undefined)).toBeNull()
    expect(clientKey(null)).toBeNull()
    expect(clientKey('')).toBeNull()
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
  const allow = { TRUSTED_PROXY_ALLOW_RANGES: '1' }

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
  })

  it.each([
    '0.0.0.0/0',
    '::/0',
    '0.0.0.0/1 128.0.0.0/1',
    '::/1 8000::/1',
    '10.0.0.0/7',
    '::ffff:0:0/96',
    '::ffff:0.0.0.0/103',
    '::/32',
    'fd00::/31',
  ])('refuses the catch-all range %j', (value) => {
    expect(() =>
      assertTrustedProxyConfig({ TRUSTED_PROXY_IPS: value }),
    ).toThrow(/shorter than \/8/)
  })

  it('refuses a STACK_GATEWAY that is not an address', () => {
    expect(() =>
      assertTrustedProxyConfig({
        ...allow,
        STACK_GATEWAY: '10.89.0.1/24',
        TRUSTED_PROXY_IPS: '10.89.0.0/24',
      }),
    ).toThrow(/STACK_GATEWAY is not/)
  })

  it('refuses an entry with a zone', () => {
    expect(() =>
      assertTrustedProxyConfig({ TRUSTED_PROXY_IPS: 'fe80::1%eth0' }),
    ).toThrow(/fe80::1%eth0/)
  })

  it.each(['10.0.0.0/8', '::ffff:10.0.0.0/104', 'fd00::/32', '2001:db8::/32'])(
    'accepts the widest range %j',
    (value) => {
      expect(() =>
        assertTrustedProxyConfig({ ...allow, STACK_GATEWAY: 'none', TRUSTED_PROXY_IPS: value }),
      ).not.toThrow()
    },
  )

  it('refuses an entry that contains the network gateway, exact or in a range', () => {
    const env = { ...allow, STACK_GATEWAY: '10.89.0.1' }
    expect(() =>
      assertTrustedProxyConfig({ ...env, TRUSTED_PROXY_IPS: '10.89.0.0/24' }),
    ).toThrow(/10\.89\.0\.0\/24.*contains the network gateway/)
    expect(() =>
      assertTrustedProxyConfig({ ...env, TRUSTED_PROXY_IPS: '10.89.0.1' }),
    ).toThrow(/gateway/)
    expect(() =>
      assertTrustedProxyConfig({
        ...env,
        TRUSTED_PROXY_IPS: '10.89.0.254, 10.89.0.248/29',
      }),
    ).not.toThrow()
    expect(() =>
      assertTrustedProxyConfig({ ...allow, STACK_GATEWAY: 'none', TRUSTED_PROXY_IPS: '10.89.0.0/24' }),
    ).not.toThrow()
  })

  it('with the opt-in and a range, refuses an unset STACK_GATEWAY unless it is none (R21-S4)', () => {
    for (const gateway of [undefined, '', '  ']) {
      expect(() =>
        assertTrustedProxyConfig({
          ...allow,
          STACK_GATEWAY: gateway,
          TRUSTED_PROXY_IPS: '172.17.0.0/16',
        }),
      ).toThrow(/STACK_GATEWAY is not set.*"none"/s)
    }
    for (const gateway of ['none', ' NONE ']) {
      expect(() =>
        assertTrustedProxyConfig({
          ...allow,
          STACK_GATEWAY: gateway,
          TRUSTED_PROXY_IPS: '172.17.0.0/16',
        }),
      ).not.toThrow()
    }
    // An exact address needs no gateway check.
    expect(() =>
      assertTrustedProxyConfig({ ...allow, TRUSTED_PROXY_IPS: '172.17.0.2' }),
    ).not.toThrow()
  })
  it('refuses a range unless TRUSTED_PROXY_ALLOW_RANGES is set, with or without STACK_GATEWAY (R20-S3)', () => {
    for (const range of ['172.17.0.0/16', '10.89.0.248/29', 'fd00::/64']) {
      for (const env of [{}, { STACK_GATEWAY: '10.89.0.1' }, prod]) {
        expect(() =>
          assertTrustedProxyConfig({ ...env, TRUSTED_PROXY_IPS: range }),
        ).toThrow(/wider than one address.*TRUSTED_PROXY_ALLOW_RANGES=1/s)
      }
    }
    expect(() =>
      assertTrustedProxyConfig({
        TRUSTED_PROXY_IPS: '10.89.0.254, 10.89.0.248/29',
      }),
    ).toThrow(/"10\.89\.0\.248\/29"/)
    for (const flag of ['0', 'false', '', 'yes']) {
      expect(() =>
        assertTrustedProxyConfig({
          TRUSTED_PROXY_ALLOW_RANGES: flag,
          TRUSTED_PROXY_IPS: '172.17.0.0/16',
        }),
      ).toThrow(/TRUSTED_PROXY_ALLOW_RANGES/)
    }
  })

  it.each([
    '10.89.0.254',
    '10.1.1.1/32',
    'fd00::2',
    'fd00::2/128',
    '::ffff:10.1.1.1/128',
  ])('takes the exact address %j without the opt-in', (value) => {
    expect(() =>
      assertTrustedProxyConfig({ TRUSTED_PROXY_IPS: value }),
    ).not.toThrow()
  })

  it('with the opt-in, still refuses a range that holds the gateway and a range under the floor', () => {
    expect(() =>
      assertTrustedProxyConfig({
        ...allow,
        STACK_GATEWAY: '172.17.0.1',
        TRUSTED_PROXY_IPS: '172.17.0.0/16',
      }),
    ).toThrow(/contains the network gateway/)
    expect(() =>
      assertTrustedProxyConfig({ ...allow, TRUSTED_PROXY_IPS: '10.0.0.0/7' }),
    ).toThrow(/shorter than \/8/)
  })

  it('names the zone as the cause when an entry has one (R20-9)', () => {
    expect(() =>
      assertTrustedProxyConfig({ TRUSTED_PROXY_IPS: 'fe80::1%eth0' }),
    ).toThrow(/has a zone/)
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

describe('trustedProxyWarnings', () => {
  it('names each entry wider than one address, and nothing for exact addresses', () => {
    expect(
      trustedProxyWarnings({
        TRUSTED_PROXY_IPS:
          '10.89.0.254, 10.89.0.248/29, fd00::2/128, fd00::/64, 10.1.1.1/32',
      }),
    ).toEqual([
      expect.stringContaining('"10.89.0.248/29"'),
      expect.stringContaining('"fd00::/64"'),
    ])
    expect(trustedProxyWarnings({})).toEqual([])
  })
})

describe('networkKey', () => {
  it('keys IPv4 and IPv4-mapped clients by /24, IPv6 clients by /48', () => {
    expect(networkKey('198.51.100.7')).toBe('198.51.100.0/24')
    expect(networkKey('198.51.100.250')).toBe('198.51.100.0/24')
    expect(networkKey('::ffff:198.51.100.7')).toBe('198.51.100.0/24')
    expect(networkKey('2001:db8:abcd:1::/64')).toBe('2001:db8:abcd::/48')
    expect(networkKey('2001:db8:abcd:ffff::/64')).toBe('2001:db8:abcd::/48')
    expect(networkKey('2001:db8:abce:1::/64')).toBe('2001:db8:abce::/48')
  })

  it('keeps a key that is not an address', () => {
    expect(networkKey('unknown')).toBe('unknown')
  })
})

describe('isLocalKey', () => {
  it.each([
    '127.0.0.1',
    '172.17.0.0/24',
    '10.89.0.0/24',
    '192.168.1.0/24',
    '169.254.1.0/24',
    '100.64.0.0/24',
    '::ffff:172.17.0.1',
    '0:0:0::/48',
    'fd00:1:2::/48',
    'fe80:0:0::/48',
  ])('is true for the local key %j', (key) => {
    expect(isLocalKey(key)).toBe(true)
  })

  it.each([
    '198.51.100.0/24',
    '8.8.8.0/24',
    '172.32.0.0/24',
    '2001:db8:abcd::/48',
    'unknown',
    '',
  ])('is false for the public or unusable key %j', (key) => {
    expect(isLocalKey(key)).toBe(false)
  })

  it('agrees with networkKey for the keys the register route computes', () => {
    expect(isLocalKey(networkKey(clientKey('172.17.0.1') ?? ''))).toBe(true)
    expect(isLocalKey(networkKey(clientKey('::1') ?? ''))).toBe(true)
    expect(isLocalKey(networkKey(clientKey('203.0.113.9') ?? ''))).toBe(false)
  })
})