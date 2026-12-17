// @vitest-environment node
// src/lib/auth/cookies.test.ts
// Unit tests for cookie utilities (TC-P2-11 through TC-P2-13): the per-request
// Secure / __Host- decision on what is written, and which cookie name is
// honoured on what is read.
//
// The Secure tests drive the REAL srvx node adapter (`toNodeHandler`), the one
// server.prod.ts runs behind: it builds `request.url` from any
// `x-forwarded-proto`, which a hand-built Request cannot reproduce. srvx is
// pinned exactly in package.json so this adapter matches the bundled one.

import { createServer, request as httpRequest } from 'node:http'
import { toNodeHandler } from 'srvx/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  buildClearCookieHeaders,
  buildSetCookieHeader,
  hasConflictingSessionCookies,
  parseSessionCookie,
  parseSessionCookies,
  refuseConflictingSessionCookies,
  requestScheme,
  serializeSetCookie,
  untrustedCookiePlan,
} from './cookies'
import type { AddressInfo } from 'node:net'
import type { RequestListener, Server } from 'node:http'

type Issue = 'set' | 'clear'

let server: Server
let port: number

beforeAll(async () => {
  const handler = toNodeHandler((request: Request) => {
    const headers = new Headers({ 'content-type': 'text/plain' })
    const issue = new URL(request.url, 'http://x').searchParams.get('issue')
    const values =
      issue === 'clear'
        ? buildClearCookieHeaders(request)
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
  for (const key of ['APP_BASE_URL', 'CLIENT_URL', 'TRUSTED_PROXY_IPS']) {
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

describe('parseSessionCookie: the name a request may use', () => {
  it('reads the plain token over http', () => {
    expect(parseSessionCookie('session_token=abc123; other=xyz', 'http')).toBe(
      'abc123',
    )
  })

  it('reads only the __Host- token over https', () => {
    expect(
      parseSessionCookie('a=b; __Host-session_token=hosttok', 'https'),
    ).toBe('hosttok')
  })

  it('ignores a plain token over https, with or without a __Host- one', () => {
    expect(parseSessionCookie('session_token=planted', 'https')).toBeNull()
    expect(
      parseSessionCookie(
        'session_token=planted; __Host-session_token=real',
        'https',
      ),
    ).toBe('real')
  })

  it('ignores a __Host- token over plain http', () => {
    expect(parseSessionCookie('__Host-session_token=x', 'http')).toBeNull()
  })

  it('treats two plain tokens over http as unauthenticated (cookie tossing)', () => {
    expect(
      parseSessionCookie('session_token=mine; session_token=planted', 'http'),
    ).toBeNull()
  })

  it('an empty __Host- value does not fall back to the plain token over https', () => {
    expect(
      parseSessionCookie('__Host-session_token=; session_token=plain', 'https'),
    ).toBeNull()
  })

  it('lists every distinct token under either name, __Host- first', () => {
    expect(
      parseSessionCookies('session_token=a; __Host-session_token=b'),
    ).toEqual(['b', 'a'])
    expect(
      parseSessionCookies('session_token=a; __Host-session_token=a'),
    ).toEqual(['a'])
    expect(parseSessionCookies('session_token=a; session_token=c')).toEqual([
      'a',
      'c',
    ])
    expect(parseSessionCookies(null)).toEqual([])
  })

  it('returns null when no session cookie, wrong case, or null header', () => {
    expect(parseSessionCookie('other=xyz', 'http')).toBeNull()
    expect(parseSessionCookie('SESSION_TOKEN=abc', 'http')).toBeNull()
    expect(parseSessionCookie(null, 'https')).toBeNull()
  })
})

describe('requestScheme: the deployment decides, not the request', () => {
  const scheme = (
    headers: Record<string, string>,
    env: object = {},
    peer?: string,
  ) => {
    const request = new Request('http://app/', { headers })
    if (peer !== undefined)
      Object.defineProperty(request, 'ip', { value: peer })
    return requestScheme(request, env as NodeJS.ProcessEnv)
  }
  const PROXY = '203.0.113.5'
  const behindProxy = { TRUSTED_PROXY_IPS: PROXY }
  const configured = { CLIENT_URL: 'https://board.example.com' }

  it('a host listed as https is https whatever the request carries ', () => {
    // No Origin, no proxy header: a page load, a GET, /authorize, a handshake.
    expect(scheme({ host: 'board.example.com' }, configured)).toBe('https')
    expect(scheme({ host: 'board.example.com:8443' }, configured)).toBe('https')
    expect(scheme({ host: 'BOARD.example.com' }, configured)).toBe('https')
    // A plain-http Origin or a plain x-forwarded-proto does not turn it http.
    expect(
      scheme(
        {
          host: 'board.example.com',
          origin: 'http://board.example.com',
          'x-forwarded-proto': 'http',
        },
        { ...configured, ...behindProxy },
        PROXY,
      ),
    ).toBe('https')
  })

  it('a host listed only as http is http, even for an https Origin or proxy proof', () => {
    const env = { CLIENT_URL: 'https://a.example,http://192.168.1.20:3000' }
    expect(scheme({ host: '192.168.1.20:3000' }, env)).toBe('http')
    expect(
      scheme(
        {
          host: '192.168.1.20:3000',
          origin: 'https://evil.test',
          'x-forwarded-proto': 'https',
        },
        { ...env, ...behindProxy },
        PROXY,
      ),
    ).toBe('http')
  })

  it('outside production, a host the deployment does not list is http unless the request proves https', () => {
    expect(scheme({ host: 'localhost:3000' }, configured)).toBe('http')
    expect(scheme({ host: 'lan:3000' })).toBe('http')
    expect(scheme({ host: 'x', origin: 'https://x' })).toBe('https')
    expect(scheme({ host: 'x', cookie: '__Host-session_token=v' })).toBe(
      'https',
    )
    expect(scheme({ host: 'x', cookie: 'session_token=v' })).toBe('http')
    expect(scheme({ host: 'x', origin: 'null' })).toBe('http')
    // An https tunnel in front of the dev server: no TRUSTED_PROXY_IPS needed.
    expect(scheme({ host: 'x', 'x-forwarded-proto': 'https' })).toBe('https')
    expect(scheme({ host: 'x', 'x-forwarded-proto': 'http' })).toBe('http')
    expect(
      scheme({ host: 'x', 'x-forwarded-proto': 'https' }, behindProxy, PROXY),
    ).toBe('https')
    // The trusted proxy's own entry, the right-most, decides.
    expect(
      scheme(
        { host: 'x', 'x-forwarded-proto': 'https, http' },
        behindProxy,
        PROXY,
      ),
    ).toBe('http')
    // From a peer that is not listed the claim counts as any client's claim.
    expect(
      scheme(
        { host: 'x', 'x-forwarded-proto': 'https, http' },
        behindProxy,
        '198.51.100.1',
      ),
    ).toBe('https')
  })

  it('in production a host the deployment does not list has no scheme, whatever the request proves', () => {
    const prod = {
      ...configured,
      NODE_ENV: 'production',
      ...behindProxy,
    }
    expect(scheme({ host: 'alias.example.com' }, prod)).toBeNull()
    expect(scheme({ host: '192.168.1.20:3000' }, prod)).toBeNull()
    expect(
      scheme(
        {
          host: 'alias.example.com',
          origin: 'https://alias.example.com',
          'x-forwarded-proto': 'https',
          cookie: '__Host-session_token=v',
        },
        prod,
      ),
    ).toBeNull()
    expect(scheme({}, prod)).toBeNull()
    expect(scheme({ host: 'board.example.com' }, prod)).toBe('https')
  })

  it('a missing or malformed Host is not a configured host', () => {
    expect(scheme({}, configured)).toBe('http')
    expect(scheme({ host: 'board.example.com/x@evil' }, configured)).toBe(
      'http',
    )
  })

  it('the hostname counts, not the port: cookies ignore ports', () => {
    const env = { APP_BASE_URL: 'https://board.example.com:8443' }
    expect(scheme({ host: 'board.example.com' }, env)).toBe('https')
    expect(scheme({ host: 'board.example.com:9' }, env)).toBe('https')
  })
})

describe('Secure follows the host (through the real srvx adapter)', () => {
  it('a configured https host: __Host- cookie with Secure, with or without an Origin', async () => {
    config({ APP_BASE_URL: 'https://board.example.com' })
    const host = 'board.example.com'
    expect((await call('set', { host }))[0]).toMatch(SECURE)
    expect(
      (await call('set', { host, origin: 'https://board.example.com' }))[0],
    ).toMatch(SECURE)
  })

  it('an https Origin on a host the deployment does not list: __Host- cookie', async () => {
    config({})
    const [cookie] = await call('set', { origin: 'https://board.example.com' })
    expect(cookie).toMatch(SECURE)
  })

  it('a LAN host on an https-configured deployment logs in with a plain cookie', async () => {
    config({ APP_BASE_URL: 'https://board.example.com' })
    const [cookie] = await call('set', {
      host: '192.168.1.20:3000',
      origin: 'http://192.168.1.20:3000',
    })
    expect(cookie).toMatch(PLAIN)
  })

  it('mixed CLIENT_URL: the https host gets Secure, the LAN http host does not', async () => {
    config({
      CLIENT_URL: 'https://board.example.com,http://192.168.1.20:3000',
    })
    const [https] = await call('set', { host: 'board.example.com' })
    const [lan] = await call('set', { host: '192.168.1.20:3000' })
    expect(https).toMatch(SECURE)
    expect(lan).toMatch(PLAIN)
  })

  it('x-forwarded-proto https on a dev host the deployment does not list: Secure', async () => {
    config({})
    const [cookie] = await call('set', { 'x-forwarded-proto': 'https' })
    expect(cookie).toMatch(SECURE)
  })

  it('x-forwarded-proto https never turns a host listed only as http into https', async () => {
    config({ CLIENT_URL: 'http://192.168.1.20:3000' })
    const [cookie] = await call('set', {
      host: '192.168.1.20:3000',
      'x-forwarded-proto': 'https',
    })
    expect(cookie).toMatch(PLAIN)
  })

  it('trusted proxy that says https, on a host the deployment does not list: Secure', async () => {
    config({ TRUSTED_PROXY_IPS: '127.0.0.1' })
    const [cookie] = await call('set', { 'x-forwarded-proto': 'https' })
    expect(cookie).toMatch(SECURE)
  })

  it('an Origin of "null" is unknown: the host decides', async () => {
    config({ APP_BASE_URL: 'https://board.example.com' })
    expect(
      (await call('set', { host: 'board.example.com', origin: 'null' }))[0],
    ).toMatch(SECURE)
  })

  it('keeps plain-http localhost and LAN working', async () => {
    config({})
    for (const host of ['localhost:4300', '192.168.1.20:4300']) {
      expect((await call('set', { host }))[0]).toMatch(PLAIN)
    }
  })
})

describe('logout clears both cookie names', () => {
  it('over https: __Host- with Secure and the plain name, both Max-Age=0', async () => {
    config({ APP_BASE_URL: 'https://board.example.com' })
    const cookies = await call('clear', { host: 'board.example.com' })
    expect(cookies).toHaveLength(2)
    expect(cookies[0]).toMatch(/^__Host-session_token=;.*Max-Age=0; Secure$/)
    expect(cookies[1]).toMatch(/^session_token=;.*Max-Age=0; Secure$/)
  })

  it('over plain http: the plain name without Secure, and the __Host- clear', async () => {
    config({ APP_BASE_URL: 'https://board.example.com' })
    const cookies = await call('clear', { host: '192.168.1.20:3000' })
    expect(cookies).toHaveLength(2)
    expect(cookies[0]).toMatch(/^__Host-session_token=;.*Max-Age=0/)
    expect(cookies[1]).toMatch(/^session_token=;.*Max-Age=0$/)
  })
})

describe('untrustedCookiePlan: a plain cookie is never honoured on an https host', () => {
  const env = {
    NODE_ENV: 'production',
    CLIENT_URL: 'https://board.example.com,http://192.168.1.20:3000',
  }
  const plan = (headers: Record<string, string>, extra = {}) =>
    untrustedCookiePlan(new Request('http://app/', { headers }), {
      ...env,
      ...extra,
    } as NodeJS.ProcessEnv)
  const https = { host: 'board.example.com' }

  it('clears the plain cookie once and ends its session, never promotes it', () => {
    const result = plan({ ...https, cookie: 'session_token=tok' })
    expect(result?.clear).toEqual([
      expect.stringMatching(/^session_token=;.*Max-Age=0; Secure$/),
    ])
    expect(result?.endTokens).toEqual(['tok'])
    expect(result?.clear.join()).not.toContain('__Host-')
  })

  it('still clears and ends a plain cookie beside a __Host- one', () => {
    const result = plan({
      ...https,
      cookie: 'session_token=old; __Host-session_token=tok',
    })
    expect(result?.endTokens).toEqual(['old'])
  })

  it('looks up at most 8 distinct plain tokens per request', () => {
    const cookie = Array.from({ length: 100 }, (_, i) => `session_token=t${i}`)
    const result = plan({ ...https, cookie: cookie.join('; ') })
    expect(result?.endTokens).toHaveLength(8)
  })

  it('on a host the deployment does not list, nothing is settled even behind a trusted proxy that says https', () => {
    const headers = {
      host: 'edge.example.net',
      'x-forwarded-proto': 'https',
      cookie: 'session_token=tok',
    }
    expect(plan(headers, { TRUSTED_PROXY_IPS: '127.0.0.1' })).toBeNull()
    expect(plan(headers)).toBeNull()
  })

  it('over plain http one plain cookie is the LAN user: nothing is cleared or ended', () => {
    const lan = { host: '192.168.1.20:3000' }
    expect(plan({ ...lan, cookie: 'session_token=tok' })).toBeNull()
  })

  it('over plain http two plain cookies end no session and send no clear', () => {
    const lan = { host: '192.168.1.20:3000' }
    expect(
      plan({ ...lan, cookie: 'session_token=mine; session_token=planted' }),
    ).toBeNull()
  })

  it('a foreign Origin settles nothing, so a sibling page cannot end or clear cookies', () => {
    expect(
      plan({
        ...https,
        origin: 'https://evil.parent.test',
        cookie: 'session_token=tok',
      }),
    ).toBeNull()
    expect(
      plan({
        ...https,
        origin: 'https://board.example.com',
        cookie: 'session_token=tok',
      })?.endTokens,
    ).toEqual(['tok'])
  })

  it('a missing or unlisted Host settles nothing in production', () => {
    expect(
      plan(
        {
          'x-forwarded-proto': 'https',
          host: 'rebind.test',
          cookie: 'session_token=tok',
        },
        { TRUSTED_PROXY_IPS: '127.0.0.1' },
      ),
    ).toBeNull()
  })

  it('no plain cookie: nothing to do', () => {
    expect(plan({ ...https, cookie: '__Host-session_token=tok' })).toBeNull()
    expect(plan(https)).toBeNull()
  })
})

describe('hasConflictingSessionCookies', () => {
  const conflict = (headers: Record<string, string>) =>
    hasConflictingSessionCookies(new Request('http://app/', { headers }), {
      CLIENT_URL: 'https://board.example.com',
    } as NodeJS.ProcessEnv)

  it('is true for two plain cookies on a plain-http host only', () => {
    const two = 'session_token=a; session_token=b'
    expect(conflict({ host: '192.168.1.20:3000', cookie: two })).toBe(true)
    expect(
      conflict({ host: '192.168.1.20:3000', cookie: 'session_token=a' }),
    ).toBe(false)
    expect(conflict({ host: 'board.example.com', cookie: two })).toBe(false)
  })
})

describe('a host the deployment does not list, in production', () => {
  const prod = {
    NODE_ENV: 'production',
    CLIENT_URL: 'https://board.example.com,http://192.168.1.20:3000',
  } as NodeJS.ProcessEnv
  const alias = { host: 'alias.example.com' }
  const request = (headers: Record<string, string>) =>
    new Request('http://app/', { headers })

  it('reads no cookie under either name', () => {
    expect(
      parseSessionCookie('__Host-session_token=a; session_token=b', null),
    ).toBeNull()
  })

  it('sets no cookie', () => {
    expect(() =>
      buildSetCookieHeader(
        'tok',
        false,
        request({ ...alias, origin: 'https://alias.example.com' }),
        prod,
      ),
    ).toThrow('alias.example.com')
  })

  it('is not a cookie conflict and settles nothing', () => {
    const headers = { ...alias, cookie: 'session_token=a; session_token=b' }
    expect(hasConflictingSessionCookies(request(headers), prod)).toBe(false)
    expect(untrustedCookiePlan(request(headers), prod)).toBeNull()
  })

  it('a listed host still reads its own cookie', () => {
    expect(requestScheme(request({ host: 'board.example.com' }), prod)).toBe(
      'https',
    )
    expect(requestScheme(request({ host: '192.168.1.20:3000' }), prod)).toBe(
      'http',
    )
  })
})

describe('dev behind an https tunnel: a sibling subdomain cannot plant the session', () => {
  // A visitor with no __Host- cookie yet, and a plain session_token a sibling
  // planted with Domain=parent.test (the attacker's own, valid session).
  const planted = { host: 'dev.parent.test', cookie: 'session_token=attacker' }
  const read = (headers: Record<string, string>, env: object) => {
    const request = new Request('http://app/', { headers })
    return parseSessionCookie(
      request.headers.get('cookie'),
      requestScheme(request, env as NodeJS.ProcessEnv),
    )
  }

  it('reads the plant on plain http (no tunnel): the one cookie is the LAN user', () => {
    expect(read(planted, {})).toBe('attacker')
  })

  it('does not read it when the tunnel says https, with nothing listed', () => {
    expect(read({ ...planted, 'x-forwarded-proto': 'https' }, {})).toBeNull()
  })

  it('does not read it when CLIENT_URL lists the tunnel origin, whatever the tunnel sends', () => {
    const env = { CLIENT_URL: 'https://dev.parent.test' }
    expect(read(planted, env)).toBeNull()
    expect(read({ ...planted, 'x-forwarded-proto': 'http' }, env)).toBeNull()
  })

  it('still reads the visitor own __Host- cookie', () => {
    expect(
      read(
        {
          ...planted,
          cookie: 'session_token=attacker; __Host-session_token=mine',
          'x-forwarded-proto': 'https',
        },
        {},
      ),
    ).toBe('mine')
  })
})

describe('conflicting plain cookies on a plain-http host: nothing is sent back', () => {
  const env = {
    NODE_ENV: 'production',
    CLIENT_URL: 'http://app.parent.test:3000',
  } as NodeJS.ProcessEnv
  const two = 'session_token=mine; session_token=planted'
  const plan = (url: string, headers: Record<string, string> = {}) =>
    untrustedCookiePlan(
      new Request(url, {
        headers: { host: 'app.parent.test:3000', cookie: two, ...headers },
      }),
      env,
    )

  it('plans no clear and ends no session, whatever the request path says', () => {
    for (const path of [
      '/',
      '/_serverFn/abc',
      '/x;Path=/',
      '/x;Path=',
      '/a,b',
      `/${'a'.repeat(1100)}`,
      '/x/',
    ]) {
      expect(plan(`http://app.parent.test:3000${path}`)).toBeNull()
    }
  })

  it('refuses sign-in without writing a cookie', () => {
    const request = new Request('http://app.parent.test:3000/x;Path=/', {
      headers: { host: 'app.parent.test:3000', cookie: two },
    })
    expect(refuseConflictingSessionCookies(request, env)).toMatchObject({
      success: false,
      error: 'SESSION_COOKIE_CONFLICT',
    })
  })
})

describe('serializeSetCookie: the one place a Set-Cookie is built', () => {
  const ok = { name: 'session_token', value: 'abc', maxAge: 10, secure: false }

  it('writes the fixed attributes for the two session cookie names', () => {
    expect(serializeSetCookie(ok)).toBe(
      'session_token=abc; HttpOnly; SameSite=Lax; Path=/; Max-Age=10',
    )
    expect(
      serializeSetCookie({
        ...ok,
        name: '__Host-session_token',
        value: '',
        maxAge: 0,
        secure: true,
      }),
    ).toBe(
      '__Host-session_token=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure',
    )
  })

  it('refuses any other name', () => {
    expect(() => serializeSetCookie({ ...ok, name: 'theme' })).toThrow('name')
  })

  it.each([
    ['semicolon', 'a;Path=/'],
    ['comma', 'a,b'],
    ['space', 'a b'],
    ['tab', 'a\tb'],
    ['newline', 'a\nSet-Cookie: x=y'],
    ['NUL', 'a\u0000b'],
    ['DEL', 'a\u007fb'],
    ['non-ASCII', 'caf\u00e9'],
    ['over 1024 bytes', 'a'.repeat(1025)],
  ])('refuses a value with %s', (_label, value) => {
    expect(() => serializeSetCookie({ ...ok, value })).toThrow('unsafe')
  })

  it('accepts a value of exactly 1024 bytes', () => {
    expect(() =>
      serializeSetCookie({ ...ok, value: 'a'.repeat(1024) }),
    ).not.toThrow()
  })

  it('refuses a Max-Age that is not a non-negative integer', () => {
    for (const maxAge of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => serializeSetCookie({ ...ok, maxAge })).toThrow('Max-Age')
    }
  })

  it('a session token that carries an attribute cannot be set', () => {
    expect(() =>
      buildSetCookieHeader(
        'tok; Path=/x',
        false,
        new Request('http://localhost/', { headers: { host: 'localhost' } }),
        { NODE_ENV: 'test' } as NodeJS.ProcessEnv,
      ),
    ).toThrow('unsafe')
  })
})
