// @vitest-environment node
// A login that ends (POST /revoke, a reused refresh token, a replayed code)
// takes the app's access tokens with it, so no app keeps working after it left
// Settings. The person's other devices on the app renew by themselves.

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { decodeJwt } from 'jose'
import { _resetKeyPairForTests } from './keys'
import { getOAuthConfig } from './config'
import { _resetCodesForTests, issueAuthCode } from './codes'
import {
  MAX_FAMILY_LIFETIME_MS,
  ROTATION_GRACE_MS,
  _resetTokenStoresForTests,
  issueTokens,
  revokeRefreshToken,
  rotateRefreshToken,
} from './tokens'
import { upsertGrant } from './grants'
import {
  listConnectedAppsHandler,
  revokeConnectedAppHandler,
} from './connections-handlers'
import { _resetTokenRateLimitForTests, handleTokenPost } from './token-endpoint'
import { handleRevokePost } from './revoke-endpoint'
import { assertTokenCurrent } from './token-version'
import type { AuthContext } from '@/lib/auth/middleware'
import {
  _resetSocketRegistryForTests,
  trackSocket,
} from '@/lib/auth/socket-registry'
import { revokeGrantSchema } from '@/data/schema'
import { makeUser, resetDb } from '@/test/db-helpers'
import { db } from '@/db'

const TRUSTED = 'mcp-claude'
const DCR = 'dcr-app-one'
const REDIRECT = 'http://127.0.0.1:10000/callback'
const VERIFIER = 'v'.repeat(43)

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
  _resetSocketRegistryForTests()
  owner = makeUser().id
  other = makeUser().id
})

afterEach(() => {
  vi.useRealTimers()
})

const context = (userId: string) =>
  ({ user: { id: userId }, session: { id: 's' } }) as unknown as AuthContext

const connect = (userId: string, clientId = TRUSTED) =>
  issueTokens(
    {
      userId,
      clientId,
      scope: 'whiteboard',
      resource: getOAuthConfig().mcpResourceUri,
    },
    getOAuthConfig(),
  )

/** Whether the MCP server and the app still accept this access token. */
function works(accessToken: string): boolean {
  const claims = decodeJwt(accessToken)
  try {
    assertTokenCurrent(claims.sub as string, claims)
    return true
  } catch {
    return false
  }
}

const form = (path: string, body: Record<string, string>) =>
  new Request(`http://localhost:3000${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  })

const revoke = (token: string, clientId = TRUSTED) =>
  handleRevokePost(form('/revoke', { token, client_id: clientId }))

async function refresh(refreshToken: string, clientId = TRUSTED) {
  const res = await handleTokenPost(
    form('/token', {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
    }),
  )
  const body = (await res.json()) as {
    access_token: string
    refresh_token: string
    expires_in: number
  }
  return { status: res.status, ...body }
}

async function authCode(userId: string): Promise<string> {
  const config = getOAuthConfig()
  return issueAuthCode(
    {
      clientId: TRUSTED,
      redirectUri: REDIRECT,
      userId,
      codeChallenge: Buffer.from(
        await crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(VERIFIER),
        ),
      ).toString('base64url'),
      codeChallengeMethod: 'S256',
      resource: config.mcpResourceUri,
      scope: 'whiteboard',
    },
    config,
  )
}

const exchange = (code: string) =>
  handleTokenPost(
    form('/token', {
      grant_type: 'authorization_code',
      code,
      client_id: TRUSTED,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    }),
  )

const listed = async (userId: string) =>
  (await listConnectedAppsHandler(context(userId), undefined)).apps.map(
    (app) => app.clientId,
  )

const disconnect = (userId: string, clientId: string) =>
  revokeConnectedAppHandler(context(userId), { clientId })

const versionRows = () =>
  (
    db.prepare('SELECT COUNT(*) AS n FROM "OauthAppVersion"').get() as {
      n: number
    }
  ).n

function agentSocket(userId: string, appKey: string) {
  const socket = {
    data: { userId, appKey, viaAgent: true },
    disconnected: false,
    disconnect() {
      socket.disconnected = true
    },
    emit() {},
    on() {},
  }
  trackSocket(socket)
  return socket
}

describe('POST /revoke', () => {
  it('ends the access token, so an app that left Settings can do nothing', async () => {
    const login = await connect(owner)
    const socket = agentSocket(owner, TRUSTED)

    await revoke(login.refreshToken)

    expect(await listed(owner)).toEqual([])
    expect(works(login.accessToken)).toBe(false)
    expect(socket.disconnected).toBe(true)
  })

  it('leaves the other devices to renew by themselves, and nobody else touched', async () => {
    const laptop = await connect(owner)
    const phone = await connect(owner)
    const otherApp = await connect(owner, DCR)
    const theirs = await connect(other)

    await revoke(laptop.refreshToken)

    expect(works(phone.accessToken)).toBe(false)
    expect(works(otherApp.accessToken)).toBe(true)
    expect(works(theirs.accessToken)).toBe(true)
    const renewed = await refresh(phone.refreshToken)
    expect(renewed.status).toBe(200)
    expect(works(renewed.access_token)).toBe(true)
    expect(await listed(owner)).toContain(TRUSTED)
  })

  it('sent again with the same token ends nothing more', async () => {
    const laptop = await connect(owner)
    const phone = await connect(owner)
    await revoke(laptop.refreshToken)
    const renewed = await refresh(phone.refreshToken)

    for (let i = 0; i < 5; i++) await revoke(laptop.refreshToken)

    expect(works(renewed.access_token)).toBe(true)
  })
})

describe('a reused refresh token', () => {
  it('ends the access tokens once, however often it is sent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const stolen = await connect(owner)
    const phone = await connect(owner)
    const rotated = await refresh(stolen.refreshToken)
    vi.advanceTimersByTime(ROTATION_GRACE_MS + 1_000)

    expect((await refresh(stolen.refreshToken)).status).toBe(400)

    expect(works(rotated.access_token)).toBe(false)
    const renewed = await refresh(phone.refreshToken)
    expect(renewed.status).toBe(200)

    for (let i = 0; i < 5; i++) await refresh(stolen.refreshToken)

    expect(works(renewed.access_token)).toBe(true)
  })

  it('sent again inside the grace window ends nothing', async () => {
    const login = await connect(owner)
    const first = await refresh(login.refreshToken)

    const retry = await refresh(login.refreshToken)

    expect(retry.status).toBe(200)
    expect(works(first.access_token)).toBe(true)
    expect(versionRows()).toBe(0)
  })
})

describe('a replayed authorization code', () => {
  it('ends the access tokens once, however often it is sent', async () => {
    const code = await authCode(owner)
    const res = await exchange(code)
    const { access_token } = (await res.json()) as { access_token: string }
    const phone = await connect(owner)

    expect((await exchange(code)).status).toBe(400)

    expect(works(access_token)).toBe(false)
    const renewed = await refresh(phone.refreshToken)
    for (let i = 0; i < 5; i++) await exchange(code)
    expect(works(renewed.access_token)).toBe(true)
  })

  it('that lands while the tokens are signed hands out nothing, and the other device renews', async () => {
    const phone = await connect(owner)
    const code = await authCode(owner)

    const first = exchange(code)
    const second = exchange(code)

    const statuses = (await Promise.all([first, second])).map((r) => r.status)
    expect(statuses).toEqual([400, 400])
    const renewed = await refresh(phone.refreshToken)
    expect(renewed.status).toBe(200)
    expect(works(renewed.access_token)).toBe(true)
  })
})

describe('a sign-in overtaken by another device ending its login', () => {
  it('still gives a working login', async () => {
    const laptop = await connect(owner)
    const code = await authCode(owner)

    const pending = exchange(code)
    await revoke(laptop.refreshToken)
    const res = await pending

    expect(res.status).toBe(200)
    const tokens = (await res.json()) as {
      access_token: string
      refresh_token: string
    }
    expect(works(tokens.access_token)).toBe(true)
    expect((await refresh(tokens.refresh_token)).status).toBe(200)
  })
})

describe('a sign-in whose versions were read before the other login ended', () => {
  it('signs again, so both of its tokens work', async () => {
    const laptop = await connect(owner)

    // issueTokens runs up to its first wait, having read the app's version.
    const pending = issueTokens(
      {
        userId: owner,
        clientId: TRUSTED,
        scope: 'whiteboard',
        resource: getOAuthConfig().mcpResourceUri,
      },
      getOAuthConfig(),
      undefined,
      { voided: () => false },
    )
    revokeRefreshToken(laptop.refreshToken, TRUSTED)
    const login = await pending

    expect(works(login.accessToken)).toBe(true)
    expect((await refresh(login.refreshToken)).status).toBe(200)
  })
})

describe('a renewal overtaken by another device ending its login', () => {
  it('still gives a working access token', async () => {
    const laptop = await connect(owner)
    const phone = await connect(owner)

    // Both run up to their first wait at once: the renewal is being signed.
    const pending = rotateRefreshToken(
      phone.refreshToken,
      TRUSTED,
      getOAuthConfig(),
    )
    revokeRefreshToken(laptop.refreshToken, TRUSTED)

    expect(works((await pending)!.accessToken)).toBe(true)
  })

  it('gives a dead one when Settings revoked the app meanwhile', async () => {
    const phone = await connect(owner)

    const pending = rotateRefreshToken(
      phone.refreshToken,
      TRUSTED,
      getOAuthConfig(),
    )
    await disconnect(owner, TRUSTED)

    expect(works((await pending)!.accessToken)).toBe(false)
  })
})

describe('an access token and the end of its login', () => {
  it('never outlives the 90-day limit that takes the app out of Settings', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const login = await connect(owner)
    db.prepare(
      'UPDATE "OauthRefreshToken" SET "familyCreatedAt" = ?, "expiresAt" = ?',
    ).run(Date.now() - MAX_FAMILY_LIFETIME_MS + 60_000, Date.now() + 60_000)

    const renewed = await refresh(login.refreshToken)

    expect(renewed.status).toBe(200)
    expect(renewed.expires_in).toBeLessThanOrEqual(60)
    const { exp } = decodeJwt(renewed.access_token)
    expect(exp).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 60)
  })
})

describe('Settings > Connections > Revoke', () => {
  it('writes nothing for an app id that names nothing', async () => {
    await connect(owner)

    for (let i = 0; i < 20; i++) await disconnect(owner, `made-up-${i}`)

    expect(versionRows()).toBe(0)
  })

  it('ends a trusted app, which has a login and no approval', async () => {
    const login = await connect(owner)

    await disconnect(owner, TRUSTED)

    expect(works(login.accessToken)).toBe(false)
  })

  it('counts an approval, or an unused code, as something to end', async () => {
    upsertGrant(owner, DCR, 'whiteboard', 'One')
    await disconnect(owner, DCR)
    await authCode(owner)
    await disconnect(owner, TRUSTED)

    expect(versionRows()).toBe(2)
  })

  it('refuses an app id too long to be one', () => {
    expect(
      revokeGrantSchema.safeParse({ clientId: 'x'.repeat(20_000) }).success,
    ).toBe(false)
    expect(
      revokeGrantSchema.safeParse({
        clientId: `https://app.example/${'a'.repeat(2000)}#0123456789abcdef`,
      }).success,
    ).toBe(true)
  })

  it('leaves a renewal after revoke and reconnect with a working token', async () => {
    await connect(owner)
    await disconnect(owner, TRUSTED)
    const again = await connect(owner)

    const renewed = await refresh(again.refreshToken)

    expect(renewed.status).toBe(200)
    expect(decodeJwt(renewed.access_token)).toMatchObject({ app_version: 1 })
    expect(works(renewed.access_token)).toBe(true)
  })
})
