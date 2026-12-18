// @vitest-environment node
// src/routes/revoke.test.ts
// /revoke ends a login of a DCR or CIMD client as well as a static one (R24-S6),
// and never fetches a CIMD document.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Route } from './revoke'
import { registerClient } from '@/lib/oauth/clients'
import { getOAuthConfig } from '@/lib/oauth/config'
import { _resetRefreshKeyForTests } from '@/lib/oauth/refresh-key'
import { _resetKeyPairForTests } from '@/lib/oauth/keys'
import {
  _resetTokenStoresForTests,
  issueTokens,
  rotateRefreshToken,
} from '@/lib/oauth/tokens'
import { db } from '@/db'

const cimdFetches = vi.hoisted(() => ({ calls: [] as Array<string> }))
vi.mock('@/lib/oauth/cimd', () => ({
  resolveCimdClient: (clientId: string) => {
    cimdFetches.calls.push(clientId)
    return Promise.resolve(null)
  },
}))

const post = (
  Route.options.server as unknown as {
    handlers: { POST: (ctx: { request: Request }) => Promise<Response> }
  }
).handlers.POST

const revoke = (params: Record<string, string>) =>
  post({
    request: new Request('http://localhost/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params),
    }),
  })

const rows = () =>
  (
    db.prepare(`SELECT COUNT(*) AS n FROM "OauthRefreshToken"`).get() as {
      n: number
    }
  ).n

async function loginOf(clientId: string): Promise<string> {
  const { refreshToken } = await issueTokens(
    {
      userId: 'user-1',
      clientId,
      scope: 'whiteboard',
      resource: 'http://localhost/mcp',
    },
    getOAuthConfig(),
  )
  return refreshToken
}

beforeEach(() => {
  vi.stubEnv('OAUTH_REFRESH_KEY', 'k'.repeat(48))
  _resetKeyPairForTests()
  _resetRefreshKeyForTests()
  _resetTokenStoresForTests()
  cimdFetches.calls.length = 0
  db.prepare(`DELETE FROM "OauthClient"`).run()
})

describe('POST /revoke', () => {
  it('ends the login of a DCR client', async () => {
    const clientId = registerClient({
      redirectUris: ['https://app.example/cb'],
    }).clientId
    const token = await loginOf(clientId)
    const res = await revoke({ token, client_id: clientId })
    expect(res.status).toBe(200)
    expect(rows()).toBe(0)
    expect(
      await rotateRefreshToken(token, clientId, getOAuthConfig()),
    ).toBeNull()
  })

  it('ends the login of a CIMD client without fetching its document', async () => {
    const clientId = 'https://app.example/oauth/client.json'
    const token = await loginOf(clientId)
    const res = await revoke({ token, client_id: clientId })
    expect(res.status).toBe(200)
    expect(rows()).toBe(0)
    expect(cimdFetches.calls).toEqual([])
  })

  it('answers 200 and changes nothing for another client_id or an unknown token', async () => {
    const clientId = registerClient({
      redirectUris: ['https://app.example/cb'],
    }).clientId
    const token = await loginOf(clientId)
    expect((await revoke({ token, client_id: 'someone-else' })).status).toBe(
      200,
    )
    expect((await revoke({ token: 'nope', client_id: clientId })).status).toBe(
      200,
    )
    expect(rows()).toBe(1)
  })

  it('refuses a request with no token or no client_id', async () => {
    expect((await revoke({ client_id: 'x' })).status).toBe(400)
    expect((await revoke({ token: 'x' })).status).toBe(400)
  })
})
