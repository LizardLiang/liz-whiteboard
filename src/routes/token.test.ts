// @vitest-environment node
// src/routes/token.test.ts
// /token validates a request first and counts it only against what the caller
// proves it holds (R22-S1, R22-S2): failures never refuse a valid token, and the
// rows a loop of rotations writes are bounded.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Route, _resetTokenRateLimitForTests } from './token'
import { registerClient } from '@/lib/oauth/clients'
import { getOAuthConfig } from '@/lib/oauth/config'
import {
  ROTATION_GRACE_MS,
  _resetReplayCacheForTests,
  _resetTokenStoresForTests,
  issueTokens,
} from '@/lib/oauth/tokens'
import { _resetKeyPairForTests } from '@/lib/oauth/keys'
import { db } from '@/db'

const post = (
  Route.options.server as unknown as {
    handlers: { POST: (ctx: { request: Request }) => Promise<Response> }
  }
).handlers.POST

function tokenRequest(
  params: Record<string, string>,
  ip = '198.51.100.7',
): Request {
  const request = new Request('http://localhost/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  })
  Object.defineProperty(request, 'ip', { value: ip })
  return request
}

const junk = (clientId: string, ip?: string) =>
  tokenRequest({ grant_type: 'nope', client_id: clientId }, ip)

const refresh = (token: string, clientId: string, ip?: string) =>
  tokenRequest(
    { grant_type: 'refresh_token', refresh_token: token, client_id: clientId },
    ip,
  )

function newClient() {
  return registerClient({ redirectUris: ['https://app.example/cb'] }).clientId
}

async function newToken(clientId: string, userId = 'user-1') {
  const { refreshToken } = await issueTokens(
    { userId, clientId, scope: 'whiteboard', resource: 'http://localhost/mcp' },
    getOAuthConfig(),
  )
  return refreshToken
}

const rows = () =>
  (db.prepare(`SELECT COUNT(*) AS n FROM "OauthRefreshToken"`).get() as {
    n: number
  }).n

beforeEach(() => {
  _resetKeyPairForTests()
  _resetTokenStoresForTests()
  _resetReplayCacheForTests()
  _resetTokenRateLimitForTests()
  db.prepare(`DELETE FROM "OauthClient"`).run()
})

describe('POST /token: failures never refuse a valid token (R22-S1)', () => {
  it('a valid refresh succeeds after 700 junk requests with the same address and client_id', async () => {
    const clientId = newClient()
    let token = await newToken(clientId)
    for (let i = 0; i < 700; i++) await post({ request: junk(clientId) })
    const res = await post({ request: refresh(token, clientId) })
    expect(res.status).toBe(200)
    token = ((await res.json()) as { refresh_token: string }).refresh_token
    expect(token).toBeTruthy()
  })

  it('answers a failed request 429 with the standard error and Retry-After once the address used its failure budget', async () => {
    const clientId = newClient()
    for (let i = 0; i < 600; i++) {
      expect((await post({ request: junk(clientId) })).status).toBe(400)
    }
    const over = await post({ request: junk(clientId) })
    expect(over.status).toBe(429)
    expect(((await over.json()) as { error: string }).error).toBe(
      'too_many_requests',
    )
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(Number(over.headers.get('retry-after'))).toBeLessThanOrEqual(60)
    expect(
      (await post({ request: junk(clientId, '203.0.113.9') })).status,
    ).toBe(400)
  })
})

describe('POST /token: rotations are counted per family and user (R22-S2)', () => {
  it('refuses the 31st rotation of one family in a minute, and another family is untouched', async () => {
    const clientId = newClient()
    let token = await newToken(clientId, 'user-a')
    const other = await newToken(clientId, 'user-b')
    for (let i = 0; i < 30; i++) {
      const res = await post({ request: refresh(token, clientId) })
      expect(res.status).toBe(200)
      token = ((await res.json()) as { refresh_token: string }).refresh_token
    }
    const over = await post({ request: refresh(token, clientId) })
    expect(over.status).toBe(429)
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0)
    expect((await post({ request: refresh(other, clientId) })).status).toBe(200)
  })

  it('counts a user across families, so many clients cannot add up to a flood', async () => {
    const tokens: Array<{ clientId: string; token: string }> = []
    for (let i = 0; i < 121; i++) {
      const clientId = newClient()
      tokens.push({ clientId, token: await newToken(clientId, 'user-c') })
    }
    const statuses: Array<number> = []
    for (const { token, clientId } of tokens) {
      statuses.push((await post({ request: refresh(token, clientId) })).status)
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(120)
    expect(statuses[120]).toBe(429)
  })

  it('deletes rotated rows once they are past the grace window, so a rotation loop leaves one live row', async () => {
    vi.useFakeTimers()
    try {
      const clientId = newClient()
      let token = await newToken(clientId)
      for (let i = 0; i < 10; i++) {
        const res = await post({ request: refresh(token, clientId) })
        expect(res.status).toBe(200)
        token = ((await res.json()) as { refresh_token: string }).refresh_token
        vi.advanceTimersByTime(ROTATION_GRACE_MS + 1000)
      }
      expect(rows()).toBeLessThanOrEqual(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
