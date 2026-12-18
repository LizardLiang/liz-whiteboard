// @vitest-environment node
// src/lib/oauth/connections-handlers.test.ts
// /settings/connections lists the apps a user approved AND the first-party logins
// that never asked for consent, and revoking either ends its refresh tokens
// (R23-S1: a trusted client's login must not be invisible to its owner).

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  listConnectedAppsHandler,
  revokeConnectedAppHandler,
} from './connections-handlers'
import { _resetGrantStoreForTests, upsertGrant } from './grants'
import { _resetRefreshKeyForTests } from './refresh-key'
import {
  _resetTokenStoresForTests,
  issueTokens,
  peekRefreshToken,
} from './tokens'
import { getOAuthConfig } from './config'
import type { AuthContext } from '@/lib/auth/middleware'
import { makeUser, resetDb } from '@/test/db-helpers'

vi.stubEnv('OAUTH_REFRESH_KEY', 'k'.repeat(48))

const ctxFor = (userId: string) =>
  ({ user: { id: userId } }) as unknown as AuthContext

beforeEach(() => {
  resetDb()
  _resetGrantStoreForTests()
  _resetRefreshKeyForTests()
  _resetTokenStoresForTests()
})

describe('connected apps', () => {
  it('lists a first-party login that has no grant, and revoking it ends its token', async () => {
    const { id: userId } = makeUser()
    const { refreshToken } = await issueTokens(
      {
        userId,
        clientId: 'mcp-claude',
        scope: 'whiteboard',
        resource: 'http://localhost/mcp',
      },
      getOAuthConfig(),
    )
    const { apps } = await listConnectedAppsHandler(ctxFor(userId), undefined)
    expect(apps).toHaveLength(1)
    expect(apps[0]).toMatchObject({
      clientId: 'mcp-claude',
      clientName: 'Claude MCP Client',
      scopes: ['whiteboard'],
    })

    await revokeConnectedAppHandler(ctxFor(userId), { clientId: 'mcp-claude' })
    expect(peekRefreshToken(refreshToken, 'mcp-claude')).toBeNull()
    expect(
      (await listConnectedAppsHandler(ctxFor(userId), undefined)).apps,
    ).toEqual([])
  })

  it("lists an approved app once, and not another user's logins", async () => {
    const { id: userId } = makeUser()
    const { id: other } = makeUser()
    upsertGrant(userId, 'client-abc', 'whiteboard', 'Some App')
    for (const user of [userId, other]) {
      await issueTokens(
        {
          userId: user,
          clientId: 'client-abc',
          scope: 'whiteboard',
          resource: 'http://localhost/mcp',
        },
        getOAuthConfig(),
      )
    }
    const { apps } = await listConnectedAppsHandler(ctxFor(userId), undefined)
    expect(apps.map((a) => a.clientName)).toEqual(['Some App'])
    expect(
      (await listConnectedAppsHandler(ctxFor(other), undefined)).apps.map(
        (a) => a.clientId,
      ),
    ).toEqual(['client-abc'])
  })
})
