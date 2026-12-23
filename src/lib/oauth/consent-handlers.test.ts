// @vitest-environment node
// src/lib/oauth/consent-handlers.test.ts
// approveConsentHandler against the real in-memory DB: a client that was removed
// while the user read the consent screen gets a clean error and no grant or
// code (R21-S3), and the grant and lastAuthorizedAt are written together.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { approveConsentHandler } from './consent-handlers'
import { _resetClientStoreForTests, getClient, registerClient } from './clients'
import { _resetCodesForTests } from './codes'
import { _resetGrantStoreForTests, getGrant } from './grants'
import {
  _resetPendingConsentForTests,
  createPendingConsent,
  peekPendingConsent,
} from './pending-consent'
import type { AuthContext } from '@/lib/auth/middleware'
import { completePasswordReset, createResetToken } from '@/data/password-reset'
import { deleteAuthSessionStrict, insertAuthSession } from '@/data/session'
import { db } from '@/db'
import { makeUser, resetDb } from '@/test/db-helpers'

const REDIRECT = 'http://127.0.0.1:19999/callback'

/** The stored session requireAuth would have handed the handler. */
function sessionOf(userId: string): AuthContext['session'] {
  const expiresAt = new Date(Date.now() + 3_600_000)
  const { id } = insertAuthSession({
    userId,
    tokenHash: `hash-${userId}`,
    expiresAt,
  })
  return { id, expiresAt }
}

function ctxFor(userId: string): AuthContext {
  return {
    user: { id: userId, username: 'u', email: `${userId}@example.com` },
    session: sessionOf(userId),
  }
}

function pendingFor(clientId: string, userId: string): string {
  return createPendingConsent({
    clientId,
    clientName: 'Test client',
    provenance: 'dcr',
    cimdOrigin: null,
    redirectUri: REDIRECT,
    redirectUris: [REDIRECT],
    scope: 'whiteboard',
    codeChallenge: 'challenge',
    codeChallengeMethod: 'S256',
    resource: 'http://localhost:8080/mcp',
    state: 'st',
    userId,
  })
}

const grantRows = () =>
  (db.prepare(`SELECT COUNT(*) AS n FROM "OauthGrant"`).get() as { n: number })
    .n

afterEach(() => {
  vi.unstubAllEnvs()
})

beforeEach(() => {
  resetDb()
  _resetClientStoreForTests()
  _resetCodesForTests()
  _resetGrantStoreForTests()
  _resetPendingConsentForTests()
})

describe('approveConsentHandler (R21-S3)', () => {
  it('writes the grant and lastAuthorizedAt together and returns a code', async () => {
    const { id: userId } = makeUser()
    const client = registerClient({ redirectUris: [REDIRECT] })
    const requestId = pendingFor(client.clientId, userId)

    const result = await approveConsentHandler(ctxFor(userId), { requestId })

    expect(result.success).toBe(true)
    expect(new URL(result.redirectUrl!).searchParams.get('code')).toBeTruthy()
    expect(getGrant(userId, client.clientId)).not.toBeNull()
    const row = db
      .prepare(`SELECT lastAuthorizedAt FROM "OauthClient" WHERE clientId = ?`)
      .get(client.clientId) as { lastAuthorizedAt: number | null }
    expect(row.lastAuthorizedAt).not.toBeNull()
  })

  it('a client removed while the user read the screen: clean error, no grant, no code', async () => {
    const { id: userId } = makeUser()
    const client = registerClient({ redirectUris: [REDIRECT] })
    const requestId = pendingFor(client.clientId, userId)
    db.prepare(`DELETE FROM "OauthClient" WHERE clientId = ?`).run(
      client.clientId,
    )
    expect(getClient(client.clientId)).toBeNull()

    const result = await approveConsentHandler(ctxFor(userId), { requestId })

    expect(result.success).toBe(false)
    expect(result.redirectUrl).toBeUndefined()
    expect(result.message).toMatch(/no longer registered/)
    expect(grantRows()).toBe(0)
  })

  it('a static client that is not first-party can be approved although it has no row (R22-2)', async () => {
    vi.stubEnv(
      'OAUTH_ALLOWED_CLIENTS',
      JSON.stringify([
        {
          clientId: 'static-app',
          name: 'Static app',
          redirectUris: [REDIRECT],
        },
      ]),
    )
    const { id: userId } = makeUser()
    const requestId = pendingFor('static-app', userId)

    const result = await approveConsentHandler(ctxFor(userId), { requestId })

    expect(result.success).toBe(true)
    expect(getGrant(userId, 'static-app')).not.toBeNull()
  })
})

describe('approveConsentHandler and a session that ends', () => {
  it('a reset that lands after the sign-in check: no grant, no code', async () => {
    const { id: userId } = makeUser()
    const client = registerClient({ redirectUris: [REDIRECT] })
    const requestId = pendingFor(client.clientId, userId)
    const ctx = ctxFor(userId)
    await createResetToken(userId, 'reset-hash')

    const approving = approveConsentHandler(ctx, { requestId })
    completePasswordReset('reset-hash', 'new-hash')
    const result = await approving

    expect(result.success).toBe(false)
    expect(result.redirectUrl).toBeUndefined()
    expect(grantRows()).toBe(0)
  })

  it('a logout that lands after the sign-in check: no grant, no code', async () => {
    const { id: userId } = makeUser()
    const client = registerClient({ redirectUris: [REDIRECT] })
    const requestId = pendingFor(client.clientId, userId)
    const ctx = ctxFor(userId)

    const approving = approveConsentHandler(ctx, { requestId })
    await deleteAuthSessionStrict(ctx.session.id)
    const result = await approving

    expect(result.success).toBe(false)
    expect(result.redirectUrl).toBeUndefined()
    expect(grantRows()).toBe(0)
  })

  it('a reset drops the requests still waiting for this user', async () => {
    const { id: userId } = makeUser()
    const { id: otherId } = makeUser()
    const mine = pendingFor('some-app', userId)
    const theirs = pendingFor('some-app', otherId)
    await createResetToken(userId, 'reset-hash')

    completePasswordReset('reset-hash', 'new-hash')

    expect(peekPendingConsent(mine)).toBeNull()
    expect(peekPendingConsent(theirs)).not.toBeNull()
  })
})
