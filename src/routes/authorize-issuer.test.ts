// @vitest-environment node
// The REAL /authorize GET handler: an https issuer is the one place a code is
// issued, and a request is read with the cookie rule of its own host.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Route } from './authorize'
import { makeUser, resetDb } from '@/test/db-helpers'
import { createUserSession } from '@/lib/auth/session'
import { _resetCodesForTests } from '@/lib/oauth/codes'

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
  resetDb()
  _resetCodesForTests()
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('APP_BASE_URL', 'https://app.example.com')
  vi.stubEnv('CLIENT_URL', 'http://lan.test:4510')
  vi.stubEnv('TRUST_PROXY', '')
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
    expect(response.headers.get('location')).toMatch(
      /^https:\/\/app\.example\.com\/login\?redirect=/,
    )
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
