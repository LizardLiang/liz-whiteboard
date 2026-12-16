// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { trustedForwardedEntry } from './proxy'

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
