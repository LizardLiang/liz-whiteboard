// @vitest-environment node
// The REAL /authorize GET handler: an https issuer is the one place a code is
// issued, and a request is read with the cookie rule of its own host.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Route } from './authorize'
import { makeUser, resetDb } from '@/test/db-helpers'
import { createUserSession } from '@/lib/auth/session'
import { _resetCodesForTests } from '@/lib/oauth/codes'
import { resetRefusalLog } from '@/lib/auth/origin-guard'

type Handler = (ctx: { request: Request }) => Promise<Response>
const GET = (
  Route as unknown as {
    options: { server: { handlers: { GET: Handler } } }
  }
).options.server.handlers.GET

const query =
  '?client_id=mcp-claude&response_type=code&code_challenge=abc&code_challenge_method=S256' +
  '&redirect_uri=' +
  encodeURIComponent('http://127.0.0.1:10000/callback')

const get = (url: string, cookie?: string) =>
  GET({
    request: new Request(url, { headers: cookie ? { cookie } : undefined }),
  })

beforeEach(() => {
  resetRefusalLog()
  resetDb()
  _resetCodesForTests()
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('APP_BASE_URL', 'https://app.example.com')
  vi.stubEnv('CLIENT_URL', 'http://lan.test:4510')
  vi.stubEnv('TRUSTED_PROXY_IPS', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('/authorize with an https issuer', () => {
  beforeEach(() => {
    vi.stubEnv('OAUTH_ISSUER', 'https://app.example.com')
  })

  it("sends a request that reached a listed http LAN host to the issuer's /authorize", async () => {
    const response = await get(`http://lan.test:4510/authorize${query}`)
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(
      `https://app.example.com/authorize${query}`,
    )
  })

  it('handles a request on the issuer host itself: anonymous goes to /login', async () => {
    const response = await get(`https://app.example.com/authorize${query}`)
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toMatch(/^\/login\?redirect=/)
  })

  it('issues a code for the __Host- user on the issuer host, and not for a plain cookie', async () => {
    const user = makeUser()
    const { token } = await createUserSession(user.id, false)
    const request = (cookie: string) =>
      new Request(`https://app.example.com/authorize${query}`, {
        headers: { host: 'app.example.com', cookie },
      })
    const planted = await GET({ request: request(`session_token=${token}`) })
    expect(planted.headers.get('location')).toMatch(/\/login\?redirect=/)
    const own = await GET({
      request: request(`__Host-session_token=${token}`),
    })
    expect(own.headers.get('location')).toMatch(
      /^http:\/\/127\.0\.0\.1:10000\/callback\?code=/,
    )
  })
})

describe('/authorize on a host the deployment does not list (issuer not https)', () => {
  it('reads no cookie: an alias goes to /login whichever cookie it carries', async () => {
    vi.stubEnv('OAUTH_ISSUER', '')
    const user = makeUser()
    const { token } = await createUserSession(user.id, false)
    for (const cookie of [
      `__Host-session_token=${token}`,
      `session_token=${token}`,
    ]) {
      const response = await GET({
        request: new Request(`http://alias.example.com/authorize${query}`, {
          headers: { host: 'alias.example.com', cookie },
        }),
      })
      expect(response.headers.get('location')).toMatch(/\/login\?redirect=/)
    }
  })
})

describe('/authorize behind a proxy that changes the Host the app sees', () => {
  // The app builds request.url from the Host header. A redirect to the issuer
  // that arrives with the same Host must be handled, not redirected again.
  const issuerOn = (origin: string) => {
    vi.stubEnv('APP_BASE_URL', origin)
    vi.stubEnv('OAUTH_ISSUER', origin)
  }

  it('a non-443 https issuer reached with a Host that lacks the port is handled here', async () => {
    issuerOn('https://board.example.com:8443')
    const response = await get(`https://board.example.com/authorize${query}`)
    expect(response.headers.get('location')).toMatch(/^\/login\?redirect=/)
  })

  it('an issuer on 443 reached as Host x:443 with no forwarded proto is handled here', async () => {
    issuerOn('https://board.example.com')
    const response = await get(`http://board.example.com:443/authorize${query}`)
    expect(response.headers.get('location')).toMatch(/^\/login\?redirect=/)
  })

  it('still redirects another hostname to the issuer, and logs it', async () => {
    issuerOn('https://board.example.com:8443')
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const response = await get(`http://lan.test:4510/authorize${query}`)
    expect(response.headers.get('location')).toBe(
      `https://board.example.com:8443/authorize${query}`,
    )
    expect(String(log.mock.calls.at(-1)?.[0])).toContain(
      'https://board.example.com:8443/authorize',
    )
    log.mockRestore()
  })

  it('a login redirect carries no origin, so a proxy that drops the port cannot break it', async () => {
    issuerOn('https://board.example.com:8443')
    const response = await get(`https://board.example.com/authorize${query}`)
    const location = response.headers.get('location')!
    expect(location.startsWith('/login?redirect=')).toBe(true)
    expect(location).not.toContain('://')
  })
})

describe('/authorize redirect log line', () => {
  beforeEach(() => {
    vi.stubEnv('APP_BASE_URL', 'https://board.example.com:8443')
    vi.stubEnv('OAUTH_ISSUER', 'https://board.example.com:8443')
    vi.stubEnv('CLIENT_URL', 'http://lan.test:4510')
    resetRefusalLog()
  })

  it('is written once per Host per window, whatever the Host or the client_id', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 5; i++) {
      await get(`http://lan.test:4510/authorize${query}`)
    }
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('spends the process-wide budget shared with the origin refusals, and cuts the Host to 255 characters', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 60; i++) {
      await get(
        `http://h${i}${'h'.repeat(7000)}.test/authorize${query}`.replace(
          /client_id=[^&]*/,
          `client_id=none${i}`,
        ),
      )
    }
    const lines = warn.mock.calls.map((call) => String(call[0]))
    expect(lines).toHaveLength(20)
    for (const line of lines) expect(line.length).toBeLessThan(600)
    warn.mockRestore()
  })
})
