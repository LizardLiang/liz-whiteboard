// @vitest-environment node
// src/lib/oauth/cimd-origins.test.ts
// isCimdUrl accepts an id only in its canonical form (R24-S1): the id is stored as
// written, while revoke, the login cap and the Settings listing key on its origin,
// so an id the URL parser rewrites would escape all three.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { grantKeyFor } from './grants'
import { isCimdUrl } from './cimd-origins'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('isCimdUrl', () => {
  it.each([
    'https://claude.ai/oauth/claude-code-client-metadata',
    'https://chatgpt.com/oauth/codex/abc123/client.json',
    'https://app.example/c.json',
    'https://app.example/',
    'https://app.example:8443/c.json',
    'https://xn--bcher-kva.example/c.json',
  ])('accepts %s', (id) => {
    expect(isCimdUrl(id)).toBe(true)
  })

  it.each([
    ['explicit default port', 'https://evil.example:443/c.json'],
    ['no path, query only', 'https://evil.example?c'],
    ['no path', 'https://evil.example'],
    ['backslash', 'https://evil.example\\c.json'],
    ['tab in the host', 'https://evil\t.example/c.json'],
    ['newline', 'https://evil.example/c.json\n'],
    ['userinfo', 'https://user:pw@evil.example/c.json'],
    ['empty userinfo', 'https://@evil.example/c.json'],
    ['query', 'https://evil.example/c.json?x=1'],
    ['empty query', 'https://evil.example/c.json?'],
    ['fragment', 'https://evil.example/c.json#frag'],
    ['unicode host', 'https://b\u00fccher.example/c.json'],
    ['upper-case host', 'https://EVIL.example/c.json'],
    ['dot segment', 'https://evil.example/a/../c.json'],
    ['http outside the test origins', 'http://evil.example/c.json'],
    ['not a URL', 'mcp-claude'],
  ])('refuses %s', (_name, id) => {
    expect(isCimdUrl(id)).toBe(false)
  })

  it('applies the same rule to a named http test origin', () => {
    vi.stubEnv('CIMD_TEST_ORIGINS', JSON.stringify(['http://localhost:4930']))
    expect(isCimdUrl('http://localhost:4930/ok.json')).toBe(true)
    expect(isCimdUrl('http://localhost:4930?c')).toBe(false)
    expect(isCimdUrl('http://localhost:4930\\b.json')).toBe(false)
  })

  it('every accepted id has its origin as a prefix, so the app key is the same', () => {
    const id = 'https://app.example:8443/c.json'
    expect(grantKeyFor(id)).toBe('https://app.example:8443')
    expect(id.startsWith(`${grantKeyFor(id)}/`)).toBe(true)
  })
})
