// src/lib/auth/cookies.test.ts
// Unit tests for cookie utilities (TC-P2-11 through TC-P2-13)

import { afterEach, describe, expect, it } from 'vitest'
import {
  buildClearCookieHeader,
  buildSetCookieHeader,
  parseSessionCookie,
} from './cookies'

describe('buildSetCookieHeader', () => {
  // TC-P2-11: no Secure flag, HttpOnly present, SameSite=Lax
  describe('TC-P2-11: cookie flags', () => {
    it('contains HttpOnly', () => {
      const header = buildSetCookieHeader('sometoken', false)
      expect(header).toContain('HttpOnly')
    })

    it('contains SameSite=Lax', () => {
      const header = buildSetCookieHeader('sometoken', false)
      expect(header).toContain('SameSite=Lax')
    })

    it('does NOT contain Secure flag (LAN HTTP development)', () => {
      const header = buildSetCookieHeader('sometoken', false)
      expect(header).not.toContain('Secure')
    })

    it('contains the session token value', () => {
      const header = buildSetCookieHeader('mytoken123', false)
      expect(header).toContain('session_token=mytoken123')
    })

    it('sets Max-Age=86400 for non-rememberMe (24h)', () => {
      const header = buildSetCookieHeader('sometoken', false)
      expect(header).toContain('Max-Age=86400')
    })

    it('sets Max-Age=2592000 for rememberMe=true (30 days)', () => {
      const header = buildSetCookieHeader('sometoken', true)
      expect(header).toContain('Max-Age=2592000')
    })
  })
})

describe('parseSessionCookie', () => {
  // TC-P2-12: extracts token from Cookie header
  describe('TC-P2-12: cookie parsing', () => {
    it('extracts token from multi-cookie header', () => {
      const result = parseSessionCookie('session_token=abc123; other=xyz')
      expect(result).toBe('abc123')
    })

    it('returns null when session_token not present', () => {
      const result = parseSessionCookie('other=xyz')
      expect(result).toBeNull()
    })

    it('returns null for null header', () => {
      const result = parseSessionCookie(null)
      expect(result).toBeNull()
    })

    it('is case-sensitive — rejects SESSION_TOKEN wrong case', () => {
      const result = parseSessionCookie('SESSION_TOKEN=abc')
      expect(result).toBeNull()
    })

    it('extracts token when session_token is the only cookie', () => {
      const result = parseSessionCookie('session_token=onlytoken')
      expect(result).toBe('onlytoken')
    })
  })
})

describe('buildClearCookieHeader', () => {
  // TC-P2-13: Max-Age=0
  describe('TC-P2-13: clear cookie', () => {
    it('contains Max-Age=0', () => {
      const header = buildClearCookieHeader()
      expect(header).toContain('Max-Age=0')
    })

    it('contains session_token in the header', () => {
      const header = buildClearCookieHeader()
      expect(header).toContain('session_token=')
    })

    it('does NOT contain Secure flag', () => {
      const header = buildClearCookieHeader()
      expect(header).not.toContain('Secure')
    })
  })
})

describe('Secure flag follows how the browser reached the app (P-8)', () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
  })
  const req = (url: string, headers: Record<string, string> = {}) =>
    new Request(url, { headers })

  it('sets Secure when the public origin is https', () => {
    process.env.APP_BASE_URL = 'https://board.example.com'
    delete process.env.TRUST_PROXY
    const request = req('http://app:3000/')
    expect(buildSetCookieHeader('t', false, request)).toContain('; Secure')
    expect(buildClearCookieHeader(request)).toContain('; Secure')
  })

  it('sets Secure when CLIENT_URL is https and APP_BASE_URL is unset', () => {
    delete process.env.APP_BASE_URL
    process.env.CLIENT_URL = 'https://board.example.com'
    expect(buildSetCookieHeader('t', false)).toContain('; Secure')
  })

  it('sets Secure for a trusted proxy that says https', () => {
    delete process.env.APP_BASE_URL
    delete process.env.CLIENT_URL
    process.env.TRUST_PROXY = '1'
    const request = req('http://app:3000/', { 'x-forwarded-proto': 'https' })
    expect(buildSetCookieHeader('t', false, request)).toContain('; Secure')
  })

  it('ignores x-forwarded-proto when no proxy is trusted', () => {
    delete process.env.APP_BASE_URL
    delete process.env.CLIENT_URL
    delete process.env.TRUST_PROXY
    const request = req('http://app:3000/', { 'x-forwarded-proto': 'https' })
    expect(buildSetCookieHeader('t', false, request)).not.toContain('Secure')
  })

  it('reads the proxy-written (last) x-forwarded-proto entry', () => {
    delete process.env.APP_BASE_URL
    process.env.TRUST_PROXY = '1'
    const spoofed = req('http://app:3000/', {
      'x-forwarded-proto': 'https, http',
    })
    expect(buildSetCookieHeader('t', false, spoofed)).not.toContain('Secure')
  })

  it('keeps plain-http LAN and localhost working', () => {
    delete process.env.APP_BASE_URL
    delete process.env.CLIENT_URL
    delete process.env.TRUST_PROXY
    for (const url of ['http://localhost:4300/', 'http://192.168.1.20:4300/']) {
      expect(buildSetCookieHeader('t', false, req(url))).not.toContain('Secure')
    }
    process.env.APP_BASE_URL = 'http://192.168.1.20:4300'
    expect(buildSetCookieHeader('t', false)).not.toContain('Secure')
  })
})
