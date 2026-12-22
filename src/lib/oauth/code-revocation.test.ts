// @vitest-environment node
// src/lib/oauth/code-revocation.test.ts
// An unused authorization code ends with the access it stands for: a password
// reset and "disconnect app" both drop it. Real stores and the real /token.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { handleTokenPost } from './token-endpoint'

import {
  completePasswordReset,
  createResetToken,
} from '@/data/password-reset'
import { registerClient } from '@/lib/oauth/clients'
import {
  _resetCodesForTests,
  issueAuthCode,
  peekAuthCode,
} from '@/lib/oauth/codes'
import { getOAuthConfig } from '@/lib/oauth/config'
import { revokeGrant } from '@/lib/oauth/grants'
import { deriveS256Challenge, generateCodeVerifier } from '@/lib/oauth/pkce'
import { _resetKeyPairForTests } from '@/lib/oauth/keys'
import { makeUser, resetDb } from '@/test/db-helpers'
import { db } from '@/db'

vi.stubEnv('OAUTH_ISSUER', 'http://localhost:3000')

const REDIRECT = 'http://127.0.0.1:19999/callback'

beforeEach(() => {
  resetDb()
  _resetCodesForTests()
  _resetKeyPairForTests()
})

function codeFor(userId: string, clientId: string, verifier = 'v'.repeat(50)) {
  const config = getOAuthConfig()
  return issueAuthCode(
    {
      clientId,
      redirectUri: REDIRECT,
      userId,
      codeChallenge: deriveS256Challenge(verifier),
      codeChallengeMethod: 'S256',
      resource: config.mcpResourceUri,
      scope: config.scopes.join(' '),
    },
    config,
  )
}

const exchange = (clientId: string, code: string, verifier: string) =>
  handleTokenPost(
    new Request('http://localhost/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      }).toString(),
    }),
  )

const refreshRows = () =>
  (
    db.prepare('SELECT COUNT(*) AS n FROM "OauthRefreshToken"').get() as {
      n: number
    }
  ).n

describe('a password reset drops the codes of that user', () => {
  it('the code cannot be exchanged, and another user keeps theirs', async () => {
    const owner = makeUser()
    await createResetToken(owner.id, `reset-${owner.id}`)
    const other = makeUser()
    const client = registerClient({ redirectUris: [REDIRECT] })
    const verifier = generateCodeVerifier()
    const code = codeFor(owner.id, client.clientId, verifier)
    const otherCode = codeFor(other.id, client.clientId)

    completePasswordReset(`reset-${owner.id}`, 'new-hash')

    const res = await exchange(client.clientId, code, verifier)
    expect(res.status).toBe(400)
    expect(refreshRows()).toBe(0)
    expect(peekAuthCode(otherCode)).not.toBeNull()
  })

  it('an exchange already issuing tokens leaves no login', async () => {
    const owner = makeUser()
    await createResetToken(owner.id, `reset-${owner.id}`)
    const client = registerClient({ redirectUris: [REDIRECT] })
    const verifier = generateCodeVerifier()
    const code = codeFor(owner.id, client.clientId, verifier)

    const tokens = await import('@/lib/oauth/tokens')
    const realIssue = tokens.issueTokens
    const spy = vi
      .spyOn(tokens, 'issueTokens')
      .mockImplementationOnce((...args) => {
        completePasswordReset(`reset-${owner.id}`, 'new-hash')
        return realIssue(...args)
      })
    const res = await exchange(client.clientId, code, verifier)
    spy.mockRestore()

    expect(res.status).toBe(400)
    expect(refreshRows()).toBe(0)
  })
})

describe('disconnecting an app drops its codes for the whole origin', () => {
  it('every document path of the origin, and only that user', () => {
    const owner = makeUser()
    const other = makeUser()
    const first = codeFor(owner.id, 'https://app.example/a.json')
    const second = codeFor(owner.id, 'https://app.example/b.json')
    const elsewhere = codeFor(owner.id, 'https://else.example/a.json')
    const otherUser = codeFor(other.id, 'https://app.example/a.json')

    revokeGrant(owner.id, 'https://app.example/a.json#0123456789abcdef')

    expect(peekAuthCode(first)).toBeNull()
    expect(peekAuthCode(second)).toBeNull()
    expect(peekAuthCode(elsewhere)).not.toBeNull()
    expect(peekAuthCode(otherUser)).not.toBeNull()
  })
})
