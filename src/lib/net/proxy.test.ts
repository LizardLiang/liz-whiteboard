// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { originScheme } from './origins'
import { ipv4ToInt } from './ipv4'
import { parseTrustedHops, trustedForwardedEntry } from './proxy'

describe('trustedForwardedEntry', () => {
  it('is null when no proxy is trusted', () => {
    expect(trustedForwardedEntry('1.2.3.4', undefined)).toBeNull()
    expect(trustedForwardedEntry('1.2.3.4', '0')).toBeNull()
  })

  it('takes the Nth entry from the right', () => {
    expect(trustedForwardedEntry('a, b, c', '1')).toBe('c')
    expect(trustedForwardedEntry('a, b, c', '2')).toBe('b')
    expect(trustedForwardedEntry('a, b, c', '3')).toBe('a')
  })

  it('is null when the header has fewer entries than hops', () => {
    expect(trustedForwardedEntry('a', '2')).toBeNull()
    expect(trustedForwardedEntry(null, '1')).toBeNull()
  })

  it('parses hop counts', () => {
    expect(parseTrustedHops('true')).toBe(1)
    expect(parseTrustedHops('3')).toBe(3)
    expect(parseTrustedHops('off')).toBe(0)
  })
})

describe('originScheme', () => {
  it('reads http and https, and treats null or garbage as unknown', () => {
    expect(originScheme('https://a.example')).toBe('https')
    expect(originScheme('http://192.168.1.2:3000')).toBe('http')
    expect(originScheme('null')).toBeNull()
    expect(originScheme('')).toBeNull()
    expect(originScheme(undefined)).toBeNull()
    expect(originScheme('ftp://a.example')).toBeNull()
  })
})

describe('ipv4ToInt', () => {
  it('parses dotted quads and rejects the rest', () => {
    expect(ipv4ToInt('10.0.0.1')).toBe(167772161)
    expect(ipv4ToInt('256.0.0.1')).toBeNull()
    expect(ipv4ToInt('1.2.3')).toBeNull()
  })
})
