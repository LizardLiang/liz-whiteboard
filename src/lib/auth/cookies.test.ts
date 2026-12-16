// @vitest-environment node
// src/lib/auth/cookies.test.ts
// Unit tests for cookie utilities (TC-P2-11 through TC-P2-13) and the
// per-request Secure / __Host- decision (P-8, R8 S1 S2 S3 S4).
//
// The Secure tests drive the REAL srvx node adapter (`toNodeHandler`), the one
// server.prod.ts runs behind: it builds `request.url` from any
// `x-forwarded-proto`, which a hand-built Request cannot reproduce.

import { createServer, request as httpRequest } from 'node:http'
import { toNodeHandler } from 'srvx/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  buildClearCookieHeaders,
  buildSetCookieHeader,
  legacyCookieUpgrade,
  parseSessionCookie,
  parseSessionCookies,
} from './cookies'
import type { AddressInfo } from 'node:net'
import type { RequestListener, Server } from 'node:http'

type Issue = 'set' | 'clear' | 'upgrade'

let server: Server
let port: number

beforeAll(async () => {
  const handler = toNodeHandler(async (request: Request) => {
    const headers = new Headers({ 'content-type': 'text/plain' })
    const issue = new URL(request.url, 'http://x').searchParams.get('issue')
    const values =
      issue === 'clear'
        ? buildClearCookieHeaders(request)
        : issue === 'upgrade'
          ? (legacyCookieUpgrade(request, {
              expiresAt: new Date(Date.now() + 3600_000),
            }) ?? [])
          : [buildSetCookieHeader('tok', false, request)]
    for (const value of values) headers.append('set-cookie', value)
    return new Response('ok', { headers })
  })
  // srvx types the handler as http1 or http2; this server is http1.
  server = createServer(handler as unknown as RequestListener)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
})

afterAll(() => {
  server.close()
})

/** One real HTTP request through srvx; resolves with the Set-Cookie values. */
function call(
  issue: Issue,
  headers: Record<string, string> = {},
): Promise<Array<string>> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path: `/?issue=${issue}`, headers },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.headers['set-cookie'] ?? []))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

const saved = { ...process.env }
afterEach(() => {
  process.env = { ...saved }
})

function config(env: Record<string, string | undefined>) {
  for (const key of ['APP_BASE_URL', 'CLIENT_URL', 'TRUST_PROXY']) {
    delete process.env[key]
  }
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) process.env[key] = value
  }
}

const SECURE = /^__Host-session_token=tok;.*; Secure$/
const PLAIN = /^session_token=tok;(?!.*Secure)/

describe('buildSetCookieHeader flags', () => {
  const req = new Request('http://localhost/')

  it('contains HttpOnly, SameSite=Lax and Path=/', () => {
    const header = buildSetCookieHeader('sometoken', false, req)
    expect(header).toContain('HttpOnly')
    expect(header).toContain('SameSite=Lax')
    expect(header).toContain('Path=/')
  })

  it('has no Secure flag and the plain name over http', () => {
    const header = buildSetCookieHeader('mytoken123', false, req)
    expect(header).not.toContain('Secure')
    expect(header).toContain('session_token=mytoken123')
    expect(header).not.toContain('__Host-')
  })

  it('sets Max-Age=86400 for non-rememberMe (24h)', () => {
    expect(buildSetCookieHeader('t', false, req)).toContain('Max-Age=86400')
  })

  it('sets Max-Age=2592000 for rememberMe=true (30 days)', () => {
    expect(buildSetCookieHeader('t', true, req)).toContain('Max-Age=2592000')
  })

  it('a __Host- cookie carries Secure, Path=/ and no Domain', () => {
    const https = new Request('http://app/', {
      headers: { origin: 'https://board.example.com' },
    })
    const header = buildSetCookieHeader('t', false, https)
    expect(header).toMatch(/^__Host-session_token=t;/)
    expect(header).toContain('; Secure')
    expect(header).toContain('Path=/')
    expect(header).not.toContain('Domain')
  })
})

describe('parseSessionCookie reads both names', () => {
  it('extracts the plain token from a multi-cookie header', () => {
    expect(parseSessionCookie('session_token=abc123; other=xyz')).toBe('abc123')
  })

  it('extracts the __Host- token', () => {
    expect(parseSessionCookie('a=b; __Host-session_token=hosttok')).toBe(
      'hosttok',
    )
  })

  it('prefers the __Host- token when both are present', () => {
    expect(
      parseSessionCookie('session_token=planted; __Host-session_token=real'),
    ).toBe('real')
  })

  it('falls back to the plain token when the __Host- value is empty', () => {
    expect(
      parseSessionCookie('__Host-session_token=; session_token=plain'),
    ).toBe('plain')
  })

  it('lists every distinct token, __Host- first', () => {
    expect(
      parseSessionCookies('session_token=a; __Host-session_token=b'),
    ).toEqual(['b', 'a'])
    expect(
      parseSessionCookies('session_token=a; __Host-session_token=a'),
    ).toEqual(['a'])
    expect(parseSessionCookies(null)).toEqual([])
  })

  it('returns null when no session cookie, wrong case, or null header', () => {
    expect(parseSessionCookie('other=xyz')).toBeNull()
    expect(parseSessionCookie('SESSION_TOKEN=abc')).toBeNull()
    expect(parseSessionCookie(null)).toBeNull()
  })
})

describe('Secure follows each request (through the real srvx adapter)', () => {
  it('https Origin: __Host- cookie with Secure', async () => {
    config({})
    const [cookie] = await call('set', { origin: 'https://board.example.com' })
    expect(cookie).toMatch(SECURE)
  })

  it('http LAN Origin on an https-configured deployment: logs in, no Secure', async () => {
    config({ APP_BASE_URL: 'https://board.example.com' })
    const [cookie] = await call('set', { origin: 'http://192.168.1.20:3000' })
    expect(cookie).toMatch(PLAIN)
  })

  it('mixed CLIENT_URL: the https user gets Secure, the LAN http user does not', async () => {
    config({
      CLIENT_URL: 'https://board.example.com,http://192.168.1.20:3000',
    })
    const [https] = await call('set', { origin: 'https://board.example.com' })
    const [lan] = await call('set', { origin: 'http://192.168.1.20:3000' })
    expect(https).toMatch(SECURE)
    expect(lan).toMatch(PLAIN)
  })

  it('spoofed x-forwarded-proto without TRUST_PROXY: no Secure', async () => {
    config({})
    const [cookie] = await call('set', { 'x-forwarded-proto': 'https' })
    expect(cookie).toMatch(PLAIN)
  })

  it('trusted proxy that says https: Secure', async () => {
    config({ TRUST_PROXY: '1' })
    const [cookie] = await call('set', { 'x-forwarded-proto': 'https' })
    expect(cookie).toMatch(SECURE)
  })

  it('trusted proxy: the entry at len-hops counts, a spoofed leading entry does not', async () => {
    config({ TRUST_PROXY: '1' })
    const [spoofed] = await call('set', { 'x-forwarded-proto': 'https, http' })
    expect(spoofed).toMatch(PLAIN)
    config({ TRUST_PROXY: '2' })
    const [two] = await call('set', { 'x-forwarded-proto': 'https, http' })
    expect(two).toMatch(SECURE)
    const [short] = await call('set', { 'x-forwarded-proto': 'https' })
    expect(short).toMatch(PLAIN)
  })

  it('the Origin wins over a trusted x-forwarded-proto', async () => {
    config({ TRUST_PROXY: '1' })
    const [cookie] = await call('set', {
      origin: 'http://192.168.1.20:3000',
      'x-forwarded-proto': 'https',
    })
    expect(cookie).toMatch(PLAIN)
  })

  it('no Origin, no trusted proxy: the configured origins decide', async () => {
    config({ APP_BASE_URL: 'https://board.example.com' })
    expect((await call('set'))[0]).toMatch(SECURE)
    config({ CLIENT_URL: 'https://a.example,http://192.168.1.20:3000' })
    expect((await call('set'))[0]).toMatch(PLAIN)
    config({})
    expect((await call('set'))[0]).toMatch(PLAIN)
  })

  it('an Origin of "null" is unknown and falls through', async () => {
    config({ APP_BASE_URL: 'https://board.example.com' })
    expect((await call('set', { origin: 'null' }))[0]).toMatch(SECURE)
  })

  it('keeps plain-http localhost and LAN working', async () => {
    config({})
    for (const origin of [
      'http://localhost:4300',
      'http://192.168.1.20:4300',
    ]) {
      expect((await call('set', { origin }))[0]).toMatch(PLAIN)
    }
  })
})

describe('logout clears both cookie names', () => {
  it('over https: __Host- with Secure and the plain name, both Max-Age=0', async () => {
    config({})
    const cookies = await call('clear', { origin: 'https://board.example.com' })
    expect(cookies).toHaveLength(2)
    expect(cookies[0]).toMatch(/^__Host-session_token=;.*Max-Age=0; Secure$/)
    expect(cookies[1]).toMatch(/^session_token=;.*Max-Age=0; Secure$/)
  })

  it('over plain http: the plain name without Secure, and the __Host- clear', async () => {
    config({ APP_BASE_URL: 'https://board.example.com' })
    const cookies = await call('clear', { origin: 'http://192.168.1.20:3000' })
    expect(cookies).toHaveLength(2)
    expect(cookies[0]).toMatch(/^__Host-session_token=;.*Max-Age=0/)
    expect(cookies[1]).toMatch(/^session_token=;.*Max-Age=0$/)
  })
})

describe('legacy cookie upgrade (S3: pre-fix cookies, nobody logged out)', () => {
  const https = { origin: 'https://board.example.com' }

  it('re-issues the plain cookie as __Host- with Secure and clears the old one', async () => {
    config({})
    const cookies = await call('upgrade', {
      ...https,
      cookie: 'session_token=tok',
    })
    expect(cookies).toHaveLength(2)
    expect(cookies[0]).toMatch(/^__Host-session_token=tok;.*; Secure$/)
    expect(cookies[0]).toMatch(/Max-Age=(3600|3599)\b/)
    expect(cookies[1]).toMatch(/^session_token=;.*Max-Age=0; Secure$/)
  })

  it('does nothing over plain http', async () => {
    config({ APP_BASE_URL: 'https://board.example.com' })
    expect(
      await call('upgrade', {
        origin: 'http://192.168.1.20:3000',
        cookie: 'session_token=tok',
      }),
    ).toEqual([])
  })

  it('does nothing when the request shows no scheme, even if every configured origin is https', async () => {
    config({ APP_BASE_URL: 'https://board.example.com' })
    expect(await call('upgrade', { cookie: 'session_token=tok' })).toEqual([])
  })

  it('upgrades on a trusted proxy that says https, with no Origin', async () => {
    config({ TRUST_PROXY: '1' })
    const cookies = await call('upgrade', {
      'x-forwarded-proto': 'https',
      cookie: 'session_token=tok',
    })
    expect(cookies[0]).toMatch(/^__Host-session_token=tok;.*; Secure$/)
    config({})
    expect(
      await call('upgrade', {
        'x-forwarded-proto': 'https',
        cookie: 'session_token=tok',
      }),
    ).toEqual([])
  })

  it('does nothing when the request has no plain cookie', async () => {
    config({})
    expect(await call('upgrade', https)).toEqual([])
    expect(
      await call('upgrade', { ...https, cookie: '__Host-session_token=tok' }),
    ).toEqual([])
  })

  it('only clears a stale plain cookie when the __Host- one is in use', async () => {
    config({})
    const cookies = await call('upgrade', {
      ...https,
      cookie: 'session_token=old; __Host-session_token=tok',
    })
    expect(cookies).toHaveLength(1)
    expect(cookies[0]).toMatch(/^session_token=;.*Max-Age=0; Secure$/)
  })

  it('keeps the remaining lifetime of a remember-me session', () => {
    const request = new Request('http://app/', {
      headers: {
        origin: 'https://board.example.com',
        cookie: 'session_token=tok',
      },
    })
    const [issued] = legacyCookieUpgrade(request, {
      expiresAt: new Date(Date.now() + 20 * 24 * 3600_000),
    })!
    const maxAge = Number(/Max-Age=(\d+)/.exec(issued)![1])
    expect(maxAge).toBeGreaterThan(20 * 24 * 3600 - 5)
    expect(maxAge).toBeLessThanOrEqual(20 * 24 * 3600)
  })
})
