// src/lib/safe-redirect.test.ts
import { describe, expect, it } from 'vitest'

import {
  isSafeRedirect,
  isSignInPath,
  redirectSearchSchema,
  sanitizeRedirect,
  sanitizeRedirectHref,
} from './safe-redirect'

describe('isSafeRedirect', () => {
  it('accepts a plain relative path', () => {
    expect(isSafeRedirect('/project/abc-123')).toBe(true)
  })

  it('accepts the root path', () => {
    expect(isSafeRedirect('/')).toBe(true)
  })

  it('rejects protocol-relative "//host" payloads', () => {
    expect(isSafeRedirect('//evil.com')).toBe(false)
    expect(isSafeRedirect('//evil.com/phish')).toBe(false)
  })

  it('rejects backslash-prefixed payloads browsers may normalize to "//host"', () => {
    expect(isSafeRedirect('/\\evil.com')).toBe(false)
  })

  it('rejects absolute URLs with a scheme', () => {
    expect(isSafeRedirect('https://evil.com')).toBe(false)
    expect(isSafeRedirect('javascript:alert(1)')).toBe(false)
  })

  it('rejects paths that do not start with a slash', () => {
    expect(isSafeRedirect('evil.com')).toBe(false)
    expect(isSafeRedirect('')).toBe(false)
  })

  it.each([
    '/\t/evil.example/x',
    '/\n/evil.example/x',
    '/\r/evil.example/x',
    '/\t\\evil.example',
    '/%09/evil.example',
    '/%0A/evil.example',
    '/%0D/evil.example',
    '/%5Cevil.example',
    '/%2509/evil.example',
    '/%2509/evil.example%',
    '/a b',
  ])('rejects %j (tab, LF, CR, backslash, raw or encoded)', (value) => {
    expect(isSafeRedirect(value)).toBe(false)
    expect(sanitizeRedirect(value)).toBe('/')
  })

  it.each([
    '/.//evil.example/x',
    '/..//evil.example/x',
    '/%2e//evil.example/x',
    '/%2E%2E//evil.example/x',
    '/a/..//evil.example/x',
    '/.%2e//evil.example/x',
  ])(
    'refuses %j: dot segments would collapse it to a protocol-relative URL',
    (value) => {
      expect(isSafeRedirect(value)).toBe(false)
      expect(sanitizeRedirect(value)).toBe('/')
      expect(sanitizeRedirectHref(value)).toBe(
        new URL('/', location.origin).href,
      )
    },
  )

  it('keeps an encoded space in a query, as the /authorize round trip carries', () => {
    const value = '/authorize?client_id=a&scope=read%20write'
    expect(isSafeRedirect(value)).toBe(true)
    expect(sanitizeRedirect(value)).toBe(value)
  })

  it('never resolves to another origin', () => {
    for (const value of ['/ok', '/a/../b?x=1#h', '/%2F%2Fevil.example']) {
      const out = sanitizeRedirect(value)
      expect(new URL(out, 'http://app.test').origin).toBe('http://app.test')
    }
  })

  it.each([
    ['tab', '/\t/evil.com'],
    ['LF', '/\n/evil.com'],
    ['CR', '/\r/evil.com'],
    ['decoded %09', decodeURIComponent('/%09/evil.com')],
    ['decoded %0a', decodeURIComponent('/%0a/evil.com')],
    ['mixed', '/\t\\/evil.com'],
    ['embedded backslash', '/foo\\bar'],
    ['space', '/ /evil.com'],
    ['NUL', '/\u0000/evil.com'],
    ['leading tab', '\t//evil.com'],
  ])('rejects control-char/backslash bypass: %s', (_n, p) => {
    expect(isSafeRedirect(p)).toBe(false)
  })

  it('rejects non-string input', () => {
    expect(isSafeRedirect(undefined as unknown as string)).toBe(false)
    expect(isSafeRedirect(null as unknown as string)).toBe(false)
  })
})

describe('sanitizeRedirectHref', () => {
  it.each([
    '/ok?x=1#h',
    '/%2F%2Fevil.example',
    '/.%2F%2Fevil.example',
    '/%2F/evil.example',
    '/　/evil.example',
    '/ /evil.example',
  ])('hands the sink an absolute same-origin URL for %j', (value) => {
    const href = sanitizeRedirectHref(value)
    const url = new URL(href)
    expect(url.origin).toBe(location.origin)
    expect(url.pathname.startsWith('//')).toBe(false)
    // The browser has nothing left to re-parse: the value is the URL checked.
    expect(href).toBe(url.href)
  })

  it.each([
    'https://evil.example',
    '//evil.example',
    '/\\evil.example',
    '/\t/evil.example',
    '/%09/evil.example',
    '/%5C%5Cevil.example',
    '/%2509/evil.example',
    '/%2509/evil.example%',
    'javascript:alert(1)',
  ])('falls back to the site root for %j', (value) => {
    expect(sanitizeRedirectHref(value)).toBe(new URL('/', location.origin).href)
  })

  it('keeps the path, query and hash of a safe value', () => {
    expect(sanitizeRedirectHref('/project/a?x=1#h')).toBe(
      new URL('/project/a?x=1#h', location.origin).href,
    )
  })
})

describe('sanitizeRedirect', () => {
  it('returns the path unchanged when safe', () => {
    expect(sanitizeRedirect('/invite/abc123')).toBe('/invite/abc123')
  })

  it('falls back to "/" when unsafe', () => {
    expect(sanitizeRedirect('//evil.com')).toBe('/')
    expect(sanitizeRedirect('https://evil.com')).toBe('/')
  })

  it('supports a custom fallback', () => {
    expect(sanitizeRedirect('//evil.com', '/dashboard')).toBe('/dashboard')
  })
})

describe('a sign-in page is never a return address', () => {
  it.each([
    '/login',
    '/login/',
    '/login//',
    '/login?redirect=/x',
    '/login#h',
    '/register',
    '/register/',
    '/a/../login',
    // The router matches these to the sign-in pages too.
    '/Login',
    '/REGISTER',
    '/%6Cogin',
  ])('refuses %j and falls back to /', (value) => {
    expect(isSafeRedirect(value)).toBe(false)
    expect(sanitizeRedirect(value)).toBe('/')
    expect(sanitizeRedirectHref(value)).toBe(new URL('/', location.origin).href)
  })

  it.each(['/login-help', '/project/login', '/oauth/register'])(
    'keeps %j',
    (value) => {
      expect(sanitizeRedirect(value)).toBe(value)
    },
  )

  it('isSignInPath judges the pathname alone', () => {
    expect(isSignInPath('/login')).toBe(true)
    expect(isSignInPath('/register/')).toBe(true)
    expect(isSignInPath('/')).toBe(false)
    expect(isSignInPath('/login-help')).toBe(false)
  })
})

describe('redirectSearchSchema', () => {
  it('keeps a string and defaults a missing value to /', () => {
    expect(redirectSearchSchema.parse({ redirect: '/a?b=1' }).redirect).toBe(
      '/a?b=1',
    )
    expect(redirectSearchSchema.parse({}).redirect).toBe('/')
  })

  // The router JSON-parses search values, so these arrive as non-strings.
  it.each([123, true, null, {}, [], 1.5, ['/x']])(
    'turns the non-string %j into / instead of failing the page',
    (value) => {
      expect(redirectSearchSchema.parse({ redirect: value }).redirect).toBe('/')
    },
  )
})
