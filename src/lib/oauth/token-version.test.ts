// @vitest-environment node
// A password reset ends every token issued before it: access, collaboration and
// render tokens carry the user's token version, and a reset raises it.

import { createRequire } from 'node:module'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { SignJWT, decodeJwt } from 'jose'
import { _resetKeyPairForTests, getSigningKeyPair } from './keys'
import { getOAuthConfig } from './config'
import { validateCollabToken } from './collab-verify'
import {
  _insertLegacyRefreshTokenForTests,
  _resetTokenStoresForTests,
  issueTokens,
  rotateRefreshToken,
} from './tokens'
import { completePasswordReset, createResetToken } from '@/data/password-reset'
import { signRenderToken, verifyRenderToken } from '@/lib/render/render-token'
import { Route as CollabTokenRoute } from '@/routes/api/collab-token'
import { handleRenderTokenRequest } from '@/routes/api/render-token'
import { authenticateSocketHandshake } from '@/lib/auth/socket-handshake'
import {
  authenticateCollabRequest,
  createRouteRateLimits,
} from '@/lib/api-route-helpers'
import {
  SERVER_ERROR_HANDSHAKE,
  UNAUTHORIZED_HANDSHAKE,
} from '@/lib/socket-protocol'
import {
  makeCanvasBoard,
  makeProject,
  makeUser,
  resetDb,
} from '@/test/db-helpers'
import { adaptDatabase, db, ensureUserTokenVersionColumn } from '@/db'
import { getRenderBoardHandler } from '@/lib/render/handlers'
import { handleCanvasAssetUpload } from '@/lib/canvas-asset/handlers'

const SECRET = 'super-secret-test-key-32chars!!!'
vi.stubEnv('MCP_CLIENT_ID', 'mcp-server')
vi.stubEnv('MCP_CLIENT_SECRET', SECRET)

let owner: string
let other: string
let resets = 0

beforeAll(() => {
  _resetKeyPairForTests()
})

beforeEach(() => {
  resetDb()
  _resetTokenStoresForTests()
  owner = makeUser().id
  other = makeUser().id
})

async function reset(userId: string): Promise<void> {
  const hash = `reset-${++resets}`
  await createResetToken(userId, hash)
  expect(completePasswordReset(hash, 'newhash')).toBe(userId)
}

const grant = (userId: string) => ({
  userId,
  clientId: 'mcp-claude',
  scope: 'whiteboard',
  resource: getOAuthConfig().mcpResourceUri,
})

const versionIn = (token: string): unknown => decodeJwt(token).token_version

/** A collaboration token as minted before token versions, or with a given one. */
async function collabToken(sub: string, version?: number): Promise<string> {
  const config = getOAuthConfig()
  const { kid, privateKey } = await getSigningKeyPair()
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({
    sub,
    token_use: 'collab',
    ...(version === undefined ? {} : { token_version: version }),
  })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer(config.issuer)
    .setAudience(config.collabResourceUri)
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + 120)
    .sign(privateKey)
}

function mint(userId: string, tokenVersion?: unknown): Promise<Response> {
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
        user_id: userId,
        ...(tokenVersion === undefined
          ? {}
          : { token_version: tokenVersion }),
      }),
    }),
  })
}

async function handshake(token: string): Promise<string | undefined> {
  let error: string | undefined
  await authenticateSocketHandshake(
    { handshake: { auth: { token }, headers: {} }, data: {} },
    (err) => {
      error = err?.message
    },
  )
  return error
}

/** Make every read of the user's token version fail, as a locked database does. */
function breakVersionReads(): () => void {
  const prepare = db.prepare.bind(db)
  const spy = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
    if (sql.includes('tokenVersion')) throw new Error('database is locked')
    return prepare(sql)
  })
  return () => spy.mockRestore()
}

describe('access tokens', () => {
  it('carry the token version the user had', async () => {
    const before = await issueTokens(grant(owner), getOAuthConfig())
    expect(versionIn(before.accessToken)).toBe(0)
    await reset(owner)
    const after = await issueTokens(grant(owner), getOAuthConfig())
    expect(versionIn(after.accessToken)).toBe(1)
  })

  it('signed while the password is reset keep the old version (code grant)', async () => {
    const pending = issueTokens(grant(owner), getOAuthConfig())
    await reset(owner)
    expect(versionIn((await pending).accessToken)).toBe(0)
  })

  it('a code grant overtaken by a reset leaves no refresh token that rotates', async () => {
    const pending = issueTokens(grant(owner), getOAuthConfig())
    await reset(owner)
    const { refreshToken } = await pending

    await expect(
      rotateRefreshToken(refreshToken, 'mcp-claude', getOAuthConfig()),
    ).resolves.toBeNull()
  })

  it('signed while the password is reset keep the old version (rotation)', async () => {
    const issued = await issueTokens(grant(owner), getOAuthConfig())
    const pending = rotateRefreshToken(
      issued.refreshToken,
      'mcp-claude',
      getOAuthConfig(),
    )
    await reset(owner)
    expect(versionIn((await pending)!.accessToken)).toBe(0)
  })

  it('signed while the password is reset keep the old version (legacy rotation)', async () => {
    const legacy = _insertLegacyRefreshTokenForTests(
      grant(owner),
      getOAuthConfig(),
    )
    const pending = rotateRefreshToken(legacy, 'mcp-claude', getOAuthConfig())
    await reset(owner)
    expect(versionIn((await pending)!.accessToken)).toBe(0)
  })
})

describe('collaboration tokens', () => {
  it('issued before a reset are refused after it; another user keeps theirs', async () => {
    const mine = await collabToken(owner, 0)
    const legacy = await collabToken(owner)
    const theirs = await collabToken(other)
    await expect(validateCollabToken(mine)).resolves.toMatchObject({
      sub: owner,
    })
    await expect(validateCollabToken(legacy)).resolves.toMatchObject({
      sub: owner,
    })
    await reset(owner)
    await expect(validateCollabToken(mine)).rejects.toThrow()
    await expect(validateCollabToken(legacy)).rejects.toThrow()
    await expect(validateCollabToken(theirs)).resolves.toMatchObject({
      sub: other,
    })
    expect(await handshake(mine)).toBe(UNAUTHORIZED_HANDSHAKE)
  })

  it('/api/collab-token refuses a version from before the reset', async () => {
    await reset(owner)
    const stale = await mint(owner, 0)
    expect(stale.status).toBe(401)
    expect(await stale.json()).toMatchObject({ error: 'token_revoked' })

    const current = await mint(owner, 1)
    expect(current.status).toBe(200)
    const { token } = (await current.json()) as { token: string }
    expect(versionIn(token)).toBe(1)
  })

  it('/api/collab-token serves an MCP server that sends no version', async () => {
    await reset(owner)
    const res = await mint(owner)
    expect(res.status).toBe(200)
    const { token } = (await res.json()) as { token: string }
    await expect(validateCollabToken(token)).resolves.toMatchObject({
      sub: owner,
    })
  })

  it('/api/collab-token refuses a version that is not a number', async () => {
    expect((await mint(owner, '0')).status).toBe(400)
  })
})

describe('render tokens', () => {
  it('issued before a reset are refused after it', async () => {
    const { token } = await signRenderToken({
      sub: owner,
      kind: 'canvas',
      boardId: 'b',
      tokenVersion: 0,
    })
    await expect(verifyRenderToken(token)).resolves.toMatchObject({
      sub: owner,
    })
    await reset(owner)
    await expect(verifyRenderToken(token)).rejects.toThrow()
  })

  it('take the version of the collaboration token that asked for them', async () => {
    await reset(owner)
    const project = makeProject({ ownerId: owner })
    const board = makeCanvasBoard({ projectId: project.id })
    const res = await handleRenderTokenRequest(
      new Request('http://localhost:3000/api/render-token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${await collabToken(owner, 1)}`,
        },
        body: JSON.stringify({ kind: 'canvas', boardId: board.id }),
      }),
    )
    expect(res.status).toBe(200)
    const { token } = (await res.json()) as { token: string }
    expect(versionIn(token)).toBe(1)
  })
})

describe('a database from before the column', () => {
  it('gets it once, keeps its users, and starts them at version 0', () => {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
    const old = adaptDatabase(new DatabaseSync(':memory:'))
    old.exec('CREATE TABLE "User" ("id" TEXT PRIMARY KEY, "email" TEXT)')
    old.exec(`INSERT INTO "User" VALUES ('u1', 'a@example.com')`)
    ensureUserTokenVersionColumn(old)
    ensureUserTokenVersionColumn(old)
    expect(old.prepare('SELECT * FROM "User"').all()).toEqual([
      { id: 'u1', email: 'a@example.com', tokenVersion: 0 },
    ])
  })
})

describe('the version cannot be read', () => {
  it('refuses with a temporary error, not as an invalid token', async () => {
    const collab = await collabToken(owner)
    const { token: render } = await signRenderToken({
      sub: owner,
      kind: 'canvas',
      boardId: 'b',
      tokenVersion: 0,
    })
    const restore = breakVersionReads()
    try {
      await expect(validateCollabToken(collab)).rejects.toMatchObject({
        name: 'TokenCheckUnavailableError',
      })
      await expect(verifyRenderToken(render)).rejects.toMatchObject({
        name: 'TokenCheckUnavailableError',
      })
      expect(await handshake(collab)).toBe(SERVER_ERROR_HANDSHAKE)
      const answer = await authenticateCollabRequest(
        new Request('http://localhost:3000/api/canvas-boards', {
          method: 'POST',
          headers: { Authorization: `Bearer ${collab}` },
        }),
        createRouteRateLimits(),
      )
      expect('response' in answer && answer.response.status).toBe(503)

      await expect(getRenderBoardHandler(render)).rejects.toMatchObject({
        name: 'TokenCheckUnavailableError',
      })
      const upload = await handleCanvasAssetUpload(
        new Request('http://localhost:3000/api/canvas-assets?boardId=b', {
          method: 'POST',
          headers: { Authorization: `Bearer ${collab}` },
        }),
      )
      expect(upload.status).toBe(503)
    } finally {
      restore()
    }
  })
})
