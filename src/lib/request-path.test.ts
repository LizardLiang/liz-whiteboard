import { describe, expect, it } from 'vitest'
import { decodeRequestPath } from './request-path'

describe('decodeRequestPath (P-1)', () => {
  it('decodes a normal path', () => {
    expect(decodeRequestPath('/assets/a%20b.js?x=1', 'example.com')).toBe(
      '/assets/a b.js',
    )
  })

  it('defaults an empty url to the root', () => {
    expect(decodeRequestPath(undefined, 'example.com')).toBe('/')
  })

  it.each([
    ['a truncated escape', '/%E0%A4%A', 'example.com'],
    ['an escape that is not UTF-8', '/%E0', 'example.com'],
    ['a Host with a space and a bracket', '/', 'a b['],
  ])('returns null for %s instead of throwing', (_name, url, host) => {
    expect(decodeRequestPath(url, host)).toBeNull()
  })
})
