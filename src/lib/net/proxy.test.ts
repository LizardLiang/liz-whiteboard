// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { parseTrustedHops, trustedForwardedEntry } from './proxy'

describe('parseTrustedHops', () => {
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
})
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
})
