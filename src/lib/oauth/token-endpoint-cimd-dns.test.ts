// @vitest-environment node
// src/lib/oauth/token-endpoint-cimd-dns.test.ts
// /token when the DNS answer for a document-based client's host fails: a lookup
// that says nothing about the host is a temporary failure, a private address is
// a refusal. The real resolveClient, cimd.ts and ssrf-guard.ts run; the
// resolver and the network are stubbed.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetTokenRateLimitForTests, handleTokenPost } from './token-endpoint'

import { _resetCimdCacheForTests } from '@/lib/oauth/cimd'
import { getOAuthConfig } from '@/lib/oauth/config'
import { _resetTokenStoresForTests, issueTokens } from '@/lib/oauth/tokens'
import { _resetKeyPairForTests } from '@/lib/oauth/keys'
import { makeUser, resetDb } from '@/test/db-helpers'

const lookup = vi.hoisted(() => vi.fn())
// The network is the stubbed global fetch; pinned-fetch.test.ts covers the
// real connection.
vi.mock('@/lib/oauth/pinned-fetch', () => ({
  pinnedFetch: (url: string, _addresses: unknown, init: RequestInit) =>
    fetch(url, init),
}))

vi.mock('node:dns/promises', () => ({ lookup, default: { lookup } }))

vi.stubEnv('OAUTH_ISSUER', 'http://localhost:3000')

const DOC_URL = 'https://app.example/client.json'
const PUBLIC = [{ address: '93.184.216.34', family: 4 }]

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.stubGlobal('fetch', () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          client_id: DOC_URL,
          redirect_uris: ['http://127.0.0.1:19999/callback'],
        }),
        { status: 200 },
      ),
    ),
  )
  resetDb()
  _resetCimdCacheForTests()
  _resetTokenStoresForTests()
  _resetTokenRateLimitForTests()
  _resetKeyPairForTests()
  lookup.mockReset()
  lookup.mockResolvedValue(PUBLIC)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const refresh = (token: string) =>
  handleTokenPost(
    new Request('http://localhost/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: DOC_URL,
        refresh_token: token,
      }).toString(),
    }),
  )

/** A login whose client loaded once, the short cache now past. */
async function renewedOnce(): Promise<string> {
  const config = getOAuthConfig()
  const issued = await issueTokens(
    {
      userId: makeUser().id,
      clientId: DOC_URL,
      scope: config.scopes.join(' '),
      resource: config.mcpResourceUri,
    },
    config,
  )
  const res = await refresh(issued.refreshToken)
  expect(res.status).toBe(200)
  const { refresh_token } = (await res.json()) as { refresh_token: string }
  vi.setSystemTime(Date.now() + 11 * 60_000)
  return refresh_token
}

describe('a renewal while the DNS lookup of the client host fails', () => {
  it('passes on the last good document when the lookup throws', async () => {
    const token = await renewedOnce()
    lookup.mockRejectedValue(new Error('EAI_AGAIN'))

    expect((await refresh(token)).status).toBe(200)
  })

  it('passes on the last good document when the lookup returns nothing', async () => {
    const token = await renewedOnce()
    lookup.mockResolvedValue([])

    expect((await refresh(token)).status).toBe(200)
  })

  it('is refused when the host now answers a private address', async () => {
    const token = await renewedOnce()
    lookup.mockResolvedValue([{ address: '10.0.0.1', family: 4 }])

    expect((await refresh(token)).status).toBe(401)
  })
})
