// @vitest-environment node
// src/routes/token.test.ts
// /token validates a request first and counts it only against what the caller
// proves it holds (R22-S1, R22-S2, R23-S2, R23-S3, R23-S4): a failed request is
// never counted, one app cannot spend another app's allowance, a refused request
// leaves its code usable, and no client is fetched for a caller holding nothing.

import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Route } from './token'
import {
  MAX_ROTATIONS_PER_FAMILY_PER_MINUTE,
  _resetTokenRateLimitForTests,
} from '@/lib/oauth/token-endpoint'
import { registerClient } from '@/lib/oauth/clients'
import { getOAuthConfig } from '@/lib/oauth/config'
import { _resetCodesForTests, issueAuthCode } from '@/lib/oauth/codes'
import { _resetRefreshKeyForTests } from '@/lib/oauth/refresh-key'
import {
  MAX_SUPERSEDED,
  ROTATION_GRACE_MS,
  _insertLegacyRefreshTokenForTests,
  _resetTokenStoresForTests,
  issueTokens,
} from '@/lib/oauth/tokens'
import { _resetKeyPairForTests } from '@/lib/oauth/keys'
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

const VERIFIER = 'v'.repeat(64)
const REDIRECT = 'https://app.example/cb'

function codeFor(clientId: string, userId: string): string {
  return issueAuthCode(
    {
      clientId,
      redirectUri: REDIRECT,
      userId,
      codeChallenge: createHash('sha256').update(VERIFIER).digest('base64url'),
      codeChallengeMethod: 'S256',
      resource: getOAuthConfig().mcpResourceUri,
      scope: 'whiteboard',
    },
    getOAuthConfig(),
  )
}

const exchange = (code: string, clientId: string) =>
  tokenRequest({
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_verifier: VERIFIER,
  })

function newClient() {
  return registerClient({ redirectUris: [REDIRECT] }).clientId
}

async function newToken(clientId: string, userId = 'user-1') {
  const { refreshToken } = await issueTokens(
    {
      userId,
      clientId,
      scope: 'whiteboard',
      resource: getOAuthConfig().mcpResourceUri,
    },
    getOAuthConfig(),
  )
  return refreshToken
}

const rows = () =>
  (
    db.prepare(`SELECT COUNT(*) AS n FROM "OauthRefreshToken"`).get() as {
      n: number
    }
  ).n

beforeEach(() => {
  vi.stubEnv('OAUTH_REFRESH_KEY', 'k'.repeat(48))
  _resetKeyPairForTests()
  _resetRefreshKeyForTests()
  _resetTokenStoresForTests()
  _resetCodesForTests()
  _resetTokenRateLimitForTests()
  cimdFetches.calls.length = 0
  db.prepare(`DELETE FROM "OauthClient"`).run()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('POST /token: failures are never counted or turned into 429 (R22-S1, R23-S3)', () => {
  it('Junk from a shared address: valid renewal succeeds after 650 invalid requests', async () => {
    const clientId = newClient()
    const token = await newToken(clientId)
    const address = '198.51.100.7'
    for (let i = 0; i < 650; i++) {
      expect((await post({ request: junk(clientId, address) })).status).toBe(
        400,
      )
    }
    const res = await post({ request: refresh(token, clientId, address) })
    expect(res.status).toBe(200)
  })

  it('a valid refresh succeeds after 700 junk requests with the same address and client_id', async () => {
    const clientId = newClient()
    const token = await newToken(clientId)
    for (let i = 0; i < 700; i++) await post({ request: junk(clientId) })
    const res = await post({ request: refresh(token, clientId) })
    expect(res.status).toBe(200)
  })

  it('answers a dead token invalid_grant while the same address floods the endpoint with junk', async () => {
    const clientId = newClient()
    const dead = await newToken(clientId)
    await post({ request: refresh(dead, clientId) })
    vi.useFakeTimers()
    vi.advanceTimersByTime(ROTATION_GRACE_MS + 1000)
    for (let i = 0; i < 1500; i++) {
      expect((await post({ request: junk(clientId) })).status).toBe(400)
    }
    const res = await post({ request: refresh(dead, clientId) })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe(
      'invalid_grant',
    )
    const unknown = await post({ request: refresh('not-a-token', clientId) })
    expect(((await unknown.json()) as { error: string }).error).toBe(
      'invalid_grant',
    )
  })
})

describe('POST /token: rotations are counted per family and per user and app (R22-S2, R23-S2)', () => {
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

  it('one noisy app cannot spend the allowance of another app of the same user', async () => {
    const noisy = newClient()
    const quiet = newClient()
    const families = await Promise.all(
      Array.from({ length: 5 }, () => newToken(noisy, 'user-c')),
    )
    const quietToken = await newToken(quiet, 'user-c')
    const statuses: Array<number> = []
    for (let i = 0; i < 30; i++) {
      for (let f = 0; f < families.length; f++) {
        const res = await post({ request: refresh(families[f], noisy) })
        statuses.push(res.status)
        if (res.status === 200) {
          families[f] = (
            (await res.json()) as { refresh_token: string }
          ).refresh_token
        }
      }
    }
    expect(statuses.filter((s) => s === 200)).toHaveLength(120)
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0)
    expect((await post({ request: refresh(quietToken, quiet) })).status).toBe(
      200,
    )
  })

  it('a code exchange refused for the limit leaves its code usable', async () => {
    vi.useFakeTimers()
    const clientId = newClient()
    for (let i = 0; i < 120; i++) {
      const res = await post({
        request: exchange(codeFor(clientId, 'user-d'), clientId),
      })
      expect(res.status).toBe(200)
    }
    const code = codeFor(clientId, 'user-d')
    const refused = await post({ request: exchange(code, clientId) })
    expect(refused.status).toBe(429)
    vi.advanceTimersByTime(61_000)
    const retried = await post({ request: exchange(code, clientId) })
    expect(retried.status).toBe(200)
    const again = await post({ request: exchange(code, clientId) })
    expect(again.status).toBe(400)
  })

  it('a code is not spent by a request refused for another reason', async () => {
    const clientId = newClient()
    const code = codeFor(clientId, 'user-e')
    const wrong = await post({
      request: tokenRequest({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: 'https://elsewhere.example/cb',
        code_verifier: VERIFIER,
      }),
    })
    expect(wrong.status).toBe(400)
    expect((await post({ request: exchange(code, clientId) })).status).toBe(200)
  })
})

describe('POST /token: no client is fetched for a caller holding nothing (R23-S4)', () => {
  const cimdId = 'https://attacker.example/client.json'

  it('fetches no CIMD document for a refresh token that names no family', async () => {
    for (const token of ['not-a-token', 'v1.x.0.y', '']) {
      if (!token) continue
      const res = await post({ request: refresh(token, cimdId) })
      expect(res.status).toBe(400)
    }
    expect(cimdFetches.calls).toEqual([])
  })

  it('fetches no CIMD document for an unknown authorization code', async () => {
    const res = await post({ request: exchange('nope', cimdId) })
    expect(res.status).toBe(400)
    expect(cimdFetches.calls).toEqual([])
  })

  it('fetches no CIMD document for a code issued to another client_id', async () => {
    const code = codeFor(newClient(), 'user-f')
    const res = await post({ request: exchange(code, cimdId) })
    expect(res.status).toBe(400)
    expect(cimdFetches.calls).toEqual([])
  })

  it('still answers an unknown static or DCR client_id with invalid_client', async () => {
    const res = await post({ request: refresh('whatever', 'no-such-client') })
    expect(res.status).toBe(401)
    expect(((await res.json()) as { error: string }).error).toBe(
      'invalid_client',
    )
  })

  it('fetches the client once a token or code issued to that client_id is held', async () => {
    await newToken(cimdId)
    const token = await newToken(cimdId)
    await post({ request: refresh(token, cimdId) })
    expect(cimdFetches.calls).toEqual([cimdId])
  })
})

describe('POST /token: rows', () => {
  it('a rotation loop leaves one row for the family', async () => {
    vi.useFakeTimers()
    const clientId = newClient()
    let token = await newToken(clientId)
    for (let i = 0; i < 10; i++) {
      const res = await post({ request: refresh(token, clientId) })
      expect(res.status).toBe(200)
      token = ((await res.json()) as { refresh_token: string }).refresh_token
      vi.advanceTimersByTime(ROTATION_GRACE_MS + 1000)
    }
    expect(rows()).toBe(1)
  })
})

describe('POST /token: a refresh key that cannot be loaded spends nothing (R24-S5)', () => {
  it('leaves a legacy token usable when the key is bad, and it refreshes once the key is fixed', async () => {
    const clientId = newClient()
    const legacy = _insertLegacyRefreshTokenForTests(
      {
        userId: 'user-1',
        clientId,
        scope: 'whiteboard',
        resource: getOAuthConfig().mcpResourceUri,
      },
      getOAuthConfig(),
    )
    vi.stubEnv('OAUTH_REFRESH_KEY', 'short')
    _resetRefreshKeyForTests()
    await expect(post({ request: refresh(legacy, clientId) })).rejects.toThrow(
      /at least 32/,
    )
    const stillLegacy = db
      .prepare(`SELECT rotated FROM "OauthRefreshToken"`)
      .all() as Array<{ rotated: number }>
    expect(stillLegacy).toEqual([{ rotated: 0 }])

    vi.stubEnv('OAUTH_REFRESH_KEY', 'k'.repeat(48))
    _resetRefreshKeyForTests()
    const res = await post({ request: refresh(legacy, clientId) })
    expect(res.status).toBe(200)
  })
})

describe('POST /token: a signing key that cannot be loaded spends nothing (R26-5)', () => {
  const dirs: Array<string> = []
  afterEach(() => {
    vi.unstubAllEnvs()
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
    _resetKeyPairForTests()
  })
  function breakSigningKey() {
    const dir = mkdtempSync(join(tmpdir(), 'lz-sign-'))
    dirs.push(dir)
    const file = join(dir, 'empty.pem')
    writeFileSync(file, '')
    vi.stubEnv('OAUTH_SIGNING_KEY_FILE', file)
    _resetKeyPairForTests()
  }
  function fixSigningKey() {
    vi.unstubAllEnvs()
    vi.stubEnv('OAUTH_REFRESH_KEY', 'k'.repeat(48))
    _resetKeyPairForTests()
  }
  const generation = () =>
    (
      db.prepare(`SELECT gen FROM "OauthRefreshToken"`).get() as {
        gen: number
      }
    ).gen

  it('a refresh that cannot be signed leaves the token unspent', async () => {
    const clientId = newClient()
    const token = await newToken(clientId)
    expect(generation()).toBe(0)
    breakSigningKey()
    await expect(post({ request: refresh(token, clientId) })).rejects.toThrow(
      /empty/,
    )
    expect(generation()).toBe(0)
    fixSigningKey()
    const res = await post({ request: refresh(token, clientId) })
    expect(res.status).toBe(200)
    expect(generation()).toBe(1)
  })

  // R27-P1: jose checks the modulus length only when it signs, so a key under 2048
  // bits used to load, pass this check, and fail in the middle of the grant.
  function useShortSigningKey(bits: number) {
    const dir = mkdtempSync(join(tmpdir(), 'lz-sign-'))
    dirs.push(dir)
    const file = join(dir, 'short.pem')
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: bits })
    writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }))
    vi.stubEnv('OAUTH_SIGNING_KEY_FILE', file)
    _resetKeyPairForTests()
  }

  it('a refresh under a 1024-bit signing key leaves the token unspent (R27-P1)', async () => {
    const clientId = newClient()
    const token = await newToken(clientId)
    useShortSigningKey(1024)
    await expect(post({ request: refresh(token, clientId) })).rejects.toThrow(
      /1024-bit RSA key: use at least 2048/,
    )
    expect(generation()).toBe(0)
    fixSigningKey()
    const res = await post({ request: refresh(token, clientId) })
    expect(res.status).toBe(200)
    expect(generation()).toBe(1)
  })

  it('a code exchange under a 1024-bit signing key leaves the code usable (R27-P1)', async () => {
    const clientId = newClient()
    const code = codeFor(clientId, 'user-1')
    useShortSigningKey(1024)
    await expect(post({ request: exchange(code, clientId) })).rejects.toThrow(
      /1024-bit/,
    )
    expect(rows()).toBe(0)
    fixSigningKey()
    const res = await post({ request: exchange(code, clientId) })
    expect(res.status).toBe(200)
  })

  it('requests refused for a signing key are not counted by the limiter (R27-P2)', async () => {
    const clientId = newClient()
    const code = codeFor(clientId, 'user-1')
    breakSigningKey()
    for (let i = 0; i < 125; i++) {
      await expect(post({ request: exchange(code, clientId) })).rejects.toThrow(
        /empty/,
      )
    }
    fixSigningKey()
    const res = await post({ request: exchange(code, clientId) })
    expect(res.status).toBe(200)
  })

  it('a code exchange that cannot be signed leaves the code usable', async () => {
    const clientId = newClient()
    const code = codeFor(clientId, 'user-1')
    breakSigningKey()
    await expect(post({ request: exchange(code, clientId) })).rejects.toThrow(
      /empty/,
    )
    expect(rows()).toBe(0)
    fixSigningKey()
    const res = await post({ request: exchange(code, clientId) })
    expect(res.status).toBe(200)
    expect(rows()).toBe(1)
  })
})

describe('the superseded list holds what the family limiter lets through (N26-5)', () => {
  it('two windows of the limiter fit in one grace window', () => {
    expect(2 * MAX_ROTATIONS_PER_FAMILY_PER_MINUTE).toBeLessThanOrEqual(
      MAX_SUPERSEDED,
    )
  })
})
describe('POST /token: a stored non-canonical CIMD client_id is refused (R24-S1)', () => {
  it.each([
    'https://evil.example:443/c.json',
    'https://evil.example?c',
    'https://evil.example\\c.json',
  ])(
    'answers 401 invalid_client for a refresh under %s, and fetches nothing',
    async (raw) => {
      const token = await newToken(raw)
      const res = await post({ request: refresh(token, raw) })
      expect(res.status).toBe(401)
      expect(((await res.json()) as { error: string }).error).toBe(
        'invalid_client',
      )
      expect(cimdFetches.calls).toEqual([])
    },
  )
})
