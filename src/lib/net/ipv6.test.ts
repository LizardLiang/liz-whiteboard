// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { ipv6ToBigInt, ipv6ToBytes } from './ipv6'

describe('ipv6ToBigInt', () => {
  it('reads :: compression, a trailing dotted quad and a zone', () => {
    expect(ipv6ToBigInt('::1')).toBe(1n)
    expect(ipv6ToBigInt('::')).toBe(0n)
    expect(ipv6ToBigInt('::1%eth0')).toBe(1n)
    expect(ipv6ToBigInt('::ffff:10.89.0.2')).toBe(
      (0xffffn << 32n) | 0x0a590002n,
    )
    expect(ipv6ToBigInt('1:2:3:4:5:6:7:8')).toBe(
      0x00010002000300040005000600070008n,
    )
  })

  it.each([
    '',
    '10.89.0.2',
    '1::2::3',
    'g::1',
    '1:2:3:4:5:6:7',
    '::ffff:1.2.3',
  ])('rejects %j', (text) => {
    expect(ipv6ToBigInt(text)).toBeNull()
  })
})

describe('ipv6ToBytes', () => {
  it('is the 16 bytes, most significant first', () => {
    expect([...(ipv6ToBytes('fe80::1') ?? [])]).toEqual([
      0xfe, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
    ])
    expect(ipv6ToBytes('nope')).toBeNull()
  })
})
