// @vitest-environment node
// src/routes/authorize-reset-race.test.ts
// A password reset that lands while /authorize waits for the client's document
// leaves no code behind. The real route and resolveClient run; only the network
// and the DNS check are stubbed.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Route } from './authorize'

import { completePasswordReset, createResetToken } from '@/data/password-reset'
import { createUserSession } from '@/lib/auth/session'
import { _resetCimdCacheForTests } from '@/lib/oauth/cimd'
import { upsertGrant } from '@/lib/oauth/grants'
import { makeUser, resetDb } from '@/test/db-helpers'

// The network is the stubbed global fetch; pinned-fetch.test.ts covers the
// real connection.
vi.mock('@/lib/oauth/pinned-fetch', () => ({
  pinnedFetch: (url: string, _addresses: unknown, init: RequestInit) =>
    fetch(url, init),
}))

vi.mock('@/lib/oauth/ssrf-guard', () => ({
  checkPublicHost: () => Promise.resolve({ allowed: true, reason: null }),
  blockedAddressReason: () => null,
}))

vi.stubEnv('OAUTH_ISSUER', 'http://localhost:3000')

const DOC_URL = 'https://app.example/client.json'
const REDIRECT = 'http://127.0.0.1:19999/callback'

let whileFetching: () => void = () => {}

beforeEach(() => {
  resetDb()
  _resetCimdCacheForTests()
  whileFetching = () => {}
  vi.stubGlobal('fetch', () => {
    whileFetching()
    return Promise.resolve(
      new Response(
        JSON.stringify({ client_id: DOC_URL, redirect_uris: [REDIRECT] }),
        { status: 200 },
      ),
    )
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** A GET /authorize with that user's session, or signed out for null. */
async function authorize(
  userId: string | null,
  redirectUri = REDIRECT,
): Promise<Response> {
  const headers: Record<string, string> = {}
  if (userId !== null) {
    const { token } = await createUserSession(userId, false)
    headers.cookie = `session_token=${token}`
  }
  const url = new URL('http://localhost:3000/authorize')
  url.search = new URLSearchParams({
    client_id: DOC_URL,
    redirect_uri: redirectUri,
    response_type: 'code',
    code_challenge: 'c'.repeat(43),
    code_challenge_method: 'S256',
    scope: 'whiteboard',
  }).toString()
  const handlers = Route.options.server!.handlers as unknown as {
    GET: (args: { request: Request }) => Promise<Response>
  }
  return handlers.GET({
    request: new Request(url, { headers }),
  })
}

function consentedUser() {
  const user = makeUser()
  upsertGrant(user.id, DOC_URL, 'whiteboard', 'App', [REDIRECT])
  return user
}

describe('/authorize and a password reset during the document fetch', () => {
  it('issues a code while the session lives', async () => {
    const res = await authorize(consentedUser().id)
    expect(res.headers.get('location')).toContain('code=')
  })

  it('sends a reset session to the login page, with no code', async () => {
    const user = consentedUser()
    await createResetToken(user.id, `reset-${user.id}`)
    whileFetching = () => {
      completePasswordReset(`reset-${user.id}`, 'new-hash')
    }

    const location = (await authorize(user.id)).headers.get('location')

    expect(location).toMatch(/^\/login\?/)
    expect(new URL(location!, 'http://x').searchParams.has('code')).toBe(false)
  })

  it('a reset during the fetch with no approval yet: no consent request', async () => {
    const user = makeUser()
    await createResetToken(user.id, `reset-${user.id}`)
    whileFetching = () => {
      completePasswordReset(`reset-${user.id}`, 'new-hash')
    }

    const location = (await authorize(user.id)).headers.get('location')

    expect(location).toMatch(/^\/login\?/)
  })

  it('fetches nothing for a signed-out request, a trusted origin included', async () => {
    vi.stubEnv('CIMD_TRUSTED_ORIGINS', JSON.stringify(['https://app.example']))
    let fetched = 0
    whileFetching = () => {
      fetched++
    }

    const res = await authorize(null)

    expect(res.headers.get('location')).toMatch(/^\/login\?/)
    expect(fetched).toBe(0)
  })

  // A signed-out answer that depended on the cache would say which apps the
  // people on this server use.
  it.each([
    ['never used', () => Promise.resolve()],
    [
      'cached',
      async () => {
        await authorize(consentedUser().id)
      },
    ],
    [
      'failed',
      async () => {
        vi.stubGlobal('fetch', () => Promise.reject(new Error('down')))
        await authorize(makeUser().id)
      },
    ],
  ])(
    'asks a signed-out caller to sign in for a document that was %s',
    async (_state, prepare) => {
      await prepare()

      const res = await authorize(null, 'https://wrong.example/callback')

      expect(res.status).toBe(302)
      expect(res.headers.get('location')).toMatch(/^\/login\?/)
    },
  )
})
