// @vitest-environment node
// src/lib/oauth/token-endpoint-cimd.test.ts
// /token with a document-based client whose document is failing or slow. The
// real resolveClient and cimd.ts run; only the network (fetch) and the DNS
// check are stubbed.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetTokenRateLimitForTests, handleTokenPost } from './token-endpoint'

import { _resetCimdCacheForTests } from '@/lib/oauth/cimd'
import { _resetCodesForTests, issueAuthCode } from '@/lib/oauth/codes'
import { getOAuthConfig } from '@/lib/oauth/config'
import { deriveS256Challenge, generateCodeVerifier } from '@/lib/oauth/pkce'
import { _resetTokenStoresForTests, issueTokens } from '@/lib/oauth/tokens'
import { _resetKeyPairForTests } from '@/lib/oauth/keys'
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
const OTHER_URL = 'https://broken.example/client.json'
const REDIRECT = 'http://127.0.0.1:19999/callback'

/** URLs whose document answers 503. */
const failing = new Set<string>()
/** Milliseconds the next fetches take, on the test's clock. */
let fetchDelayMs = 0
const fetchSpy = vi.fn((input: string | URL | Request) => {
  const url = String(input)
  if (fetchDelayMs > 0) vi.setSystemTime(Date.now() + fetchDelayMs)
  if (failing.has(url)) {
    return Promise.resolve(new Response('busy', { status: 503 }))
  }
  return Promise.resolve(
    new Response(
      JSON.stringify({ client_id: url, redirect_uris: [REDIRECT] }),
      { status: 200 },
    ),
  )
})

const fetchesOf = (url: string) =>
  fetchSpy.mock.calls.filter(([input]) => String(input) === url).length

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.stubGlobal('fetch', fetchSpy)
  resetDb()
  _resetCimdCacheForTests()
  _resetCodesForTests()
  _resetTokenStoresForTests()
  _resetTokenRateLimitForTests()
  _resetKeyPairForTests()
  failing.clear()
  fetchDelayMs = 0
  fetchSpy.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function post(form: Record<string, string>) {
  return handleTokenPost(
    new Request('http://localhost/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
    }),
  )
}

const refresh = (url: string, token: string) =>
  post({ grant_type: 'refresh_token', client_id: url, refresh_token: token })

async function loginFor(url: string) {
  const config = getOAuthConfig()
  const issued = await issueTokens(
    {
      userId: makeUser().id,
      clientId: url,
      scope: config.scopes.join(' '),
      resource: config.mcpResourceUri,
    },
    config,
  )
  return issued.refreshToken
}

const tokenOf = async (res: Response) =>
  ((await res.json()) as { refresh_token: string }).refresh_token

describe('a failing client document is remembered for a short time', () => {
  it('refreshes send one fetch, then another after 30 seconds', async () => {
    const token = await loginFor(DOC_URL)
    failing.add(DOC_URL)

    for (let i = 0; i < 20; i++) {
      expect((await refresh(DOC_URL, token)).status).toBe(401)
    }
    expect(fetchesOf(DOC_URL)).toBe(1)

    failing.delete(DOC_URL)
    vi.setSystemTime(Date.now() + 31_000)
    expect((await refresh(DOC_URL, token)).status).toBe(200)
    expect(fetchesOf(DOC_URL)).toBe(2)
  })

  it('code exchanges send one fetch', async () => {
    const config = getOAuthConfig()
    const verifier = generateCodeVerifier()
    const code = issueAuthCode(
      {
        clientId: DOC_URL,
        redirectUri: REDIRECT,
        userId: makeUser().id,
        codeChallenge: deriveS256Challenge(verifier),
        codeChallengeMethod: 'S256',
        resource: config.mcpResourceUri,
        scope: config.scopes.join(' '),
      },
      config,
    )
    failing.add(DOC_URL)

    for (let i = 0; i < 20; i++) {
      const res = await post({
        grant_type: 'authorization_code',
        client_id: DOC_URL,
        code,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      })
      expect(res.status).toBe(401)
    }
    expect(fetchesOf(DOC_URL)).toBe(1)
  })

  it('refreshes that arrive together share one fetch', async () => {
    const token = await loginFor(DOC_URL)
    failing.add(DOC_URL)

    await Promise.all(
      Array.from({ length: 10 }, () => refresh(DOC_URL, token)),
    )

    expect(fetchesOf(DOC_URL)).toBe(1)
  })

  it('one login is counted before its client is resolved', async () => {
    const token = await loginFor(DOC_URL)
    failing.add(DOC_URL)

    const statuses: Array<number> = []
    for (let i = 0; i < 32; i++) {
      statuses.push((await refresh(DOC_URL, token)).status)
    }

    expect(statuses.slice(0, 30)).toEqual(Array(30).fill(401))
    expect(statuses.slice(30)).toEqual([429, 429])
  })
})

describe('Check first: a valid renewal passes while other callers fail', () => {
  it('junk requests and another app with a failing document block nothing', async () => {
    const good = await loginFor(DOC_URL)
    const broken = await loginFor(OTHER_URL)
    failing.add(OTHER_URL)

    for (let i = 0; i < 50; i++) {
      await refresh(OTHER_URL, broken)
      await refresh(DOC_URL, 'junk')
    }

    expect((await refresh(DOC_URL, good)).status).toBe(200)
    expect(fetchesOf(OTHER_URL)).toBe(1)
  })

  it('a client that resolved before still renews while its document fails', async () => {
    const first = await loginFor(DOC_URL)
    const second = await tokenOf(await refresh(DOC_URL, first))
    failing.add(DOC_URL)
    vi.setSystemTime(Date.now() + 11 * 60_000)

    const third = await refresh(DOC_URL, second)
    expect(third.status).toBe(200)
    const again = await refresh(DOC_URL, await tokenOf(third))
    expect(again.status).toBe(200)
    // One good fetch, then one failed fetch that both later renewals share.
    expect(fetchesOf(DOC_URL)).toBe(2)
  })
})

describe('a slow document fetch does not turn an honest renewal into theft', () => {
  it('judges the token by the moment the request arrived', async () => {
    const first = await loginFor(DOC_URL)
    const second = await tokenOf(await refresh(DOC_URL, first))

    // The losing half of a race arrives 8 s after the winner, inside the 10 s
    // grace window, and its document fetch takes 5 s more.
    vi.setSystemTime(Date.now() + 8_000)
    _resetCimdCacheForTests()
    fetchDelayMs = 5_000
    const straggler = await refresh(DOC_URL, first)

    expect(straggler.status).toBe(200)
    expect(await tokenOf(straggler)).toBe(second)
    fetchDelayMs = 0
    expect((await refresh(DOC_URL, second)).status).toBe(200)
  })

  it('a used token arriving after the window still ends the login', async () => {
    const first = await loginFor(DOC_URL)
    const second = await tokenOf(await refresh(DOC_URL, first))

    vi.setSystemTime(Date.now() + 11_000)
    expect((await refresh(DOC_URL, first)).status).toBe(400)
    expect((await refresh(DOC_URL, second)).status).toBe(400)
  })
})
