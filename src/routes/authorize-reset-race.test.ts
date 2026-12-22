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

async function authorize(userId: string): Promise<Response> {
  const { token } = await createUserSession(userId, false)
  const url = new URL('http://localhost:3000/authorize')
  url.search = new URLSearchParams({
    client_id: DOC_URL,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: 'c'.repeat(43),
    code_challenge_method: 'S256',
    scope: 'whiteboard',
  }).toString()
  const handlers = Route.options.server!.handlers as unknown as {
    GET: (args: { request: Request }) => Promise<Response>
  }
  return handlers.GET({
    request: new Request(url, {
      headers: { cookie: `session_token=${token}` },
    }),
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
})
