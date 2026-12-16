// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { ipv4ToInt } from './ipv4'

describe('ipv4ToInt', () => {
  it('parses dotted quads and rejects the rest', () => {
    expect(ipv4ToInt('10.0.0.1')).toBe(167772161)
    expect(ipv4ToInt('256.0.0.1')).toBeNull()
    expect(ipv4ToInt('1.2.3')).toBeNull()
  })
})
