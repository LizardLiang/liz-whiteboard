// @vitest-environment node
// Disconnecting an app in Settings ends the tokens that app already holds for
// that user, at once. Other apps, other users and browser sessions keep working,
// and connecting the app again works.

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { SignJWT, decodeJwt } from 'jose'
import { _resetKeyPairForTests, getSigningKeyPair } from './keys'
import { getOAuthConfig } from './config'
import { validateCollabToken } from './collab-verify'
import { _resetCodesForTests, issueAuthCode } from './codes'
import { _resetTokenStoresForTests, issueTokens } from './tokens'
import { upsertGrant } from './grants'
import { revokeConnectedAppHandler } from './connections-handlers'
import { _resetTokenRateLimitForTests, handleTokenPost } from './token-endpoint'
import type { AuthContext } from '@/lib/auth/middleware'
import type { GuardedSocket } from '@/lib/auth/socket-registry'
import {
  Route as CollabTokenRoute,
  _resetRateLimitsForTests,
} from '@/routes/api/collab-token'
import { handleRenderTokenRequest } from '@/routes/api/render-token'
import { verifyRenderToken } from '@/lib/render/render-token'
import { authenticateSocketHandshake } from '@/lib/auth/socket-handshake'
import { admitSocket } from '@/lib/auth/socket-guard'
import {
  _resetSocketRegistryForTests,
  trackSocket,
} from '@/lib/auth/socket-registry'
import {
  authenticateCollabRequest,
  createRouteRateLimits,
} from '@/lib/api-route-helpers'
import { SERVER_ERROR_HANDSHAKE } from '@/lib/socket-protocol'
import {
  makeCanvasBoard,
  makeProject,
  makeUser,
  resetDb,
} from '@/test/db-helpers'
import { db } from '@/db'

const SECRET = 'super-secret-test-key-32chars!!!'
vi.stubEnv('MCP_CLIENT_ID', 'mcp-server')
vi.stubEnv('MCP_CLIENT_SECRET', SECRET)

const TRUSTED = 'mcp-claude'
const APP = 'dcr-app-one'

let owner: string
let other: string

beforeAll(() => {
  _resetKeyPairForTests()
})

beforeEach(() => {
  resetDb()
  _resetTokenStoresForTests()
  _resetCodesForTests()
  _resetTokenRateLimitForTests()
  _resetRateLimitsForTests()
  _resetSocketRegistryForTests()
  owner = makeUser().id
  other = makeUser().id
})

const context = (userId: string) =>
  ({ user: { id: userId }, session: { id: 's' } }) as unknown as AuthContext

/** Settings > Connections > Revoke. */
const disconnect = (userId: string, clientId: string) =>
  revokeConnectedAppHandler(context(userId), { clientId })

const connect = (userId: string, clientId: string) =>
  issueTokens(
    {
      userId,
      clientId,
      scope: 'whiteboard',
      resource: getOAuthConfig().mcpResourceUri,
    },
    getOAuthConfig(),
  )

function mintRequest(body: Record<string, unknown>): Promise<Response> {
  const { handlers } = (
    CollabTokenRoute.options as unknown as {
      server: {
        handlers: { POST: (ctx: { request: Request }) => Promise<Response> }
      }
    }
  ).server
  return handlers.POST({
    request: new Request('http://localhost:3000/api/collab-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: 'mcp-server',
        client_secret: SECRET,
        ...body,
      }),
    }),
  })
}

/** What the MCP server asks for, from the access token it was sent. */
function mintFor(accessToken: string): Promise<Response> {
  const claims = decodeJwt(accessToken)
  return mintRequest({
    user_id: claims.sub,
    token_version: claims.token_version ?? 0,
    ...(claims.app_key === undefined
      ? { token_iat: claims.iat }
      : { app_key: claims.app_key, app_version: claims.app_version }),
  })
}

async function collabFor(accessToken: string): Promise<string> {
  const res = await mintFor(accessToken)
  expect(res.status).toBe(200)
  return ((await res.json()) as { token: string }).token
}

const api = (collab: string) =>
  authenticateCollabRequest(
    new Request('http://localhost:3000/api/x', {
      headers: { Authorization: `Bearer ${collab}` },
    }),
    createRouteRateLimits(),
  )

async function apiStatus(collab: string): Promise<number> {
  const result = await api(collab)
  return 'response' in result ? result.response.status : 200
}

function fakeSocket(data: Record<string, unknown>) {
  const socket = {
    data,
    disconnected: false,
    disconnect() {
      socket.disconnected = true
    },
    emit() {},
    on() {},
  }
  return socket as typeof socket & GuardedSocket
}

async function agentSocket(collab: string) {
  const socket = fakeSocket({})
  const next = vi.fn()
  await authenticateSocketHandshake(
    { handshake: { auth: { token: collab }, headers: {} }, data: socket.data },
    next,
  )
  return { socket, next }
}

describe('disconnecting an app', () => {
  it('signs the app and its version into the access token', async () => {
    const { accessToken } = await connect(owner, TRUSTED)

    expect(decodeJwt(accessToken)).toMatchObject({
      app_key: TRUSTED,
      app_version: 0,
    })
  })

  it('refuses the collaboration token of that app and user only', async () => {
    const mine = await connect(owner, TRUSTED)
    const myOtherApp = await connect(owner, APP)
    const theirs = await connect(other, TRUSTED)
    const collab = {
      mine: await collabFor(mine.accessToken),
      myOtherApp: await collabFor(myOtherApp.accessToken),
      theirs: await collabFor(theirs.accessToken),
    }

    await disconnect(owner, TRUSTED)

    expect(await apiStatus(collab.mine)).toBe(401)
    await expect(validateCollabToken(collab.mine)).rejects.toThrow()
    expect(await apiStatus(collab.myOtherApp)).toBe(200)
    expect(await apiStatus(collab.theirs)).toBe(200)
  })

  it('mints nothing more for the access token, and does again after a reconnect', async () => {
    const mine = await connect(owner, TRUSTED)

    await disconnect(owner, TRUSTED)

    expect((await mintFor(mine.accessToken)).status).toBe(401)

    const again = await connect(owner, TRUSTED)
    expect(decodeJwt(again.accessToken)).toMatchObject({ app_version: 1 })
    expect(await apiStatus(await collabFor(again.accessToken))).toBe(200)
  })

  it('covers an app with a consent row, whose row it deletes', async () => {
    upsertGrant(owner, APP, 'whiteboard', 'One')
    const mine = await connect(owner, APP)

    await disconnect(owner, APP)

    expect((await mintFor(mine.accessToken)).status).toBe(401)
  })

  it('refuses the render link made from the token', async () => {
    const project = makeProject({ ownerId: owner }).id
    const boardId = makeCanvasBoard({ projectId: project }).id
    const mine = await connect(owner, TRUSTED)
    const collab = await collabFor(mine.accessToken)
    const res = await handleRenderTokenRequest(
      new Request('http://localhost:3000/api/render-token', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${collab}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ kind: 'canvas', boardId }),
      }),
    )
    expect(res.status).toBe(200)
    const { token } = (await res.json()) as { token: string }
    await expect(verifyRenderToken(token)).resolves.toMatchObject({ boardId })

    await disconnect(owner, TRUSTED)

    await expect(verifyRenderToken(token)).rejects.toThrow()
  })

  it('closes the live sockets of that app, and no other', async () => {
    const mine = await connect(owner, TRUSTED)
    const myOtherApp = await connect(owner, APP)
    const theirs = await connect(other, TRUSTED)
    const sockets = {
      mine: (await agentSocket(await collabFor(mine.accessToken))).socket,
      myOtherApp: (await agentSocket(await collabFor(myOtherApp.accessToken)))
        .socket,
      theirs: (await agentSocket(await collabFor(theirs.accessToken))).socket,
      browser: fakeSocket({
        userId: owner,
        sessionId: 'browser',
        viaAgent: false,
      }),
    }
    Object.values(sockets).forEach((socket) => trackSocket(socket))

    await disconnect(owner, TRUSTED)

    expect(sockets.mine.disconnected).toBe(true)
    expect(sockets.myOtherApp.disconnected).toBe(false)
    expect(sockets.theirs.disconnected).toBe(false)
    expect(sockets.browser.disconnected).toBe(false)
  })

  it('does not admit a socket whose app was disconnected during the role check', async () => {
    const mine = await connect(owner, TRUSTED)
    const { socket } = await agentSocket(await collabFor(mine.accessToken))

    const admitted = await admitSocket(socket, async () => {
      await disconnect(owner, TRUSTED)
      return 'project-1'
    })

    expect(admitted).toBeNull()
    expect(socket.disconnected).toBe(true)
  })

  it('leaves no refresh token when a code exchange is overtaken by it', async () => {
    const config = getOAuthConfig()
    const verifier = 'v'.repeat(43)
    const challenge = Buffer.from(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
    ).toString('base64url')
    const code = issueAuthCode(
      {
        clientId: TRUSTED,
        redirectUri: 'http://127.0.0.1:10000/callback',
        userId: owner,
        codeChallenge: challenge,
        codeChallengeMethod: 'S256',
        resource: config.mcpResourceUri,
        scope: 'whiteboard',
      },
      config,
    )
    const exchange = handleTokenPost(
      new Request('http://localhost:3000/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: TRUSTED,
          redirect_uri: 'http://127.0.0.1:10000/callback',
          code_verifier: verifier,
        }).toString(),
      }),
    )
    await disconnect(owner, TRUSTED)
    await exchange

    const rows = db
      .prepare('SELECT COUNT(*) AS n FROM "OauthRefreshToken"')
      .get() as { n: number }
    expect(rows.n).toBe(0)
  })

  describe('a token that names no app (issued before the claim)', () => {
    async function claimless(sub: string, issuedAt: number): Promise<string> {
      const config = getOAuthConfig()
      const { kid, privateKey } = await getSigningKeyPair()
      const now = Math.floor(Date.now() / 1000)
      return new SignJWT({ sub, token_use: 'collab' })
        .setProtectedHeader({ alg: 'RS256', kid })
        .setIssuer(config.issuer)
        .setAudience(config.collabResourceUri)
        .setIssuedAt(issuedAt)
        .setNotBefore(issuedAt)
        .setExpirationTime(now + 120)
        .sign(privateKey)
    }
    const now = () => Math.floor(Date.now() / 1000)

    it('keeps working until its user disconnects something', async () => {
      const mine = await claimless(owner, now() - 5)
      const theirs = await claimless(other, now() - 5)
      expect(await apiStatus(mine)).toBe(200)

      await connect(owner, TRUSTED)

      await disconnect(owner, TRUSTED)

      expect(await apiStatus(mine)).toBe(401)
      expect(await apiStatus(theirs)).toBe(200)
    })

    it('works when it was issued after the disconnect', async () => {
      await connect(owner, TRUSTED)
      await disconnect(owner, TRUSTED)

      expect(await apiStatus(await claimless(owner, now() + 2))).toBe(200)
    })

    it('mints nothing for an access token issued before the disconnect', async () => {
      const issuedAt = now() - 5
      await connect(owner, TRUSTED)
      await disconnect(owner, TRUSTED)

      const res = await mintRequest({ user_id: owner, token_iat: issuedAt })

      expect(res.status).toBe(401)
    })

    it('keeps the age of the access token in the collaboration token', async () => {
      const issuedAt = now() - 60
      const res = await mintRequest({ user_id: owner, token_iat: issuedAt })
      const { token } = (await res.json()) as { token: string }
      expect(decodeJwt(token).iat).toBe(issuedAt)

      await connect(owner, TRUSTED)

      await disconnect(owner, TRUSTED)

      expect(await apiStatus(token)).toBe(401)
    })
  })

  // An MCP server from before the app claims names no app and keeps the
  // collaboration token it was given, for any of the user's apps. A revoke
  // cannot be applied to it, and must not break the user's other apps.
  it('leaves a token minted for an older MCP server working', async () => {
    const res = await mintRequest({ user_id: owner, token_version: 0 })
    const { token } = (await res.json()) as { token: string }

    await disconnect(owner, TRUSTED)

    expect(await apiStatus(token)).toBe(200)
  })

  it('answers a temporary error when the versions cannot be read', async () => {
    const mine = await connect(owner, TRUSTED)
    const collab = await collabFor(mine.accessToken)
    db.exec('ALTER TABLE "OauthAppVersion" RENAME TO "OauthAppVersionAway"')
    try {
      expect(await apiStatus(collab)).toBe(503)
      const { next } = await agentSocket(collab)
      expect((next.mock.calls[0][0] as Error).message).toBe(
        SERVER_ERROR_HANDSHAKE,
      )
    } finally {
      db.exec('ALTER TABLE "OauthAppVersionAway" RENAME TO "OauthAppVersion"')
    }
  })

  it('refuses a malformed app claim in the mint request', async () => {
    for (const body of [
      { app_key: 5 },
      { app_key: '' },
      { app_version: 'x' },
      { token_iat: 1.5 },
    ]) {
      expect((await mintRequest({ user_id: owner, ...body })).status).toBe(400)
    }
  })
})
