// @vitest-environment node
// src/lib/oauth/tokens.test.ts
// Unit tests for issueTokens, rotateRefreshToken, revokeRefreshToken,
// peekRefreshToken.
//
// Uses a real SQLite in-memory database (DATABASE_URL=:memory: from vitest.config.ts)
// and real RS256 keys (same as production) — same pattern as collab-verify.test.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { _resetKeyPairForTests } from './keys'
import { _resetRefreshKeyForTests, getRefreshKey } from './refresh-key'
import {
  MAX_FAMILIES_PER_USER_CLIENT,
  MAX_FAMILY_LIFETIME_MS,
  ROTATION_GRACE_MS,
  _insertLegacyRefreshTokenForTests,
  _resetTokenStoresForTests,
  issueTokens,
  listRefreshClients,
  peekRefreshToken,
  revokeRefreshToken,
  rotateRefreshToken,
} from './tokens'
import type { OAuthConfig } from './config'
import { db } from '@/db'

// Minimal OAuthConfig sufficient for token tests.
const TEST_ISSUER = 'http://localhost:3000'
const TEST_RESOURCE = 'http://localhost:3011/mcp'

vi.stubEnv('OAUTH_ISSUER', TEST_ISSUER)
vi.stubEnv('MCP_RESOURCE_URI', TEST_RESOURCE)
vi.stubEnv('OAUTH_REFRESH_KEY', 'k'.repeat(48))

const config: OAuthConfig = {
  issuer: TEST_ISSUER,
  mcpResourceUri: TEST_RESOURCE,
  collabResourceUri: 'http://localhost:3010',
  mcpClientId: 'mcp-server',
  mcpClientSecret: 'secret-secret-secret-secret-secret',
  collabTokenTtl: 120,
  scopes: ['whiteboard'],
  accessTokenTtl: 60, // 1 min in tests (faster expiry checks)
  refreshTokenTtl: 300, // 5 min in tests
  authCodeTtl: 120,
  clients: [],
}

const DAY_MS = 24 * 60 * 60 * 1000

const testParams = {
  userId: 'user-1',
  clientId: 'mcp-claude',
  scope: 'whiteboard',
  resource: TEST_RESOURCE,
}

const rowCount = () =>
  (
    db.prepare(`SELECT COUNT(*) as n FROM "OauthRefreshToken"`).get() as {
      n: number
    }
  ).n

const rotate = (token: string, clientId = 'mcp-claude') =>
  rotateRefreshToken(token, clientId, config)

/** Rotate `token`, expect success, return the new refresh token. */
async function rotated(token: string): Promise<string> {
  const result = await rotate(token)
  expect(result).not.toBeNull()
  return result!.refreshToken
}

beforeEach(() => {
  _resetKeyPairForTests()
  _resetRefreshKeyForTests()
  _resetTokenStoresForTests()
})

afterEach(() => {
  vi.useRealTimers()
})

// ---------------------------------------------------------------------------
// TC-RT-01: Issue tokens returns expected shape
// ---------------------------------------------------------------------------
describe('TC-RT-01: issueTokens returns expected shape', () => {
  it('returns access token, refresh token, expiresIn, scope', async () => {
    const result = await issueTokens(testParams, config)
    expect(result.tokenType).toBe('Bearer')
    expect(result.expiresIn).toBe(60)
    expect(result.scope).toBe('whiteboard')
    expect(result.accessToken.split('.').length).toBe(3) // JWT format
    expect(result.refreshToken).toMatch(/^v1\.[0-9a-f-]{36}\.0\.[\w-]{43}$/)
  })

  it('stores one row per login, holding no copy of the token', async () => {
    const result = await issueTokens(testParams, config)
    expect(rowCount()).toBe(1)
    const row = db.prepare(`SELECT * FROM "OauthRefreshToken"`).get() as Record<
      string,
      unknown
    >
    expect(row.rotated).toBe(0)
    expect(row.gen).toBe(0)
    expect(row.userId).toBe('user-1')
    expect(row.clientId).toBe('mcp-claude')
    expect(row.scope).toBe('whiteboard')
    expect(JSON.stringify(row)).not.toContain(result.refreshToken)
    expect(JSON.stringify(row)).not.toContain(result.refreshToken.split('.')[3])
  })
})

// ---------------------------------------------------------------------------
// TC-RT-02: Rotation moves the family to its next generation
// ---------------------------------------------------------------------------
describe('TC-RT-02: rotate refresh token', () => {
  it('returns new tokens and keeps one row for the family', async () => {
    const first = await issueTokens(testParams, config)
    const second = await rotate(first.refreshToken)

    expect(second).not.toBeNull()
    expect(second!.tokenType).toBe('Bearer')
    expect(second!.refreshToken).not.toBe(first.refreshToken)
    expect(second!.refreshToken).toMatch(/\.1\./)
    expect(second!.scope).toBe('whiteboard')
    expect(rowCount()).toBe(1)
    expect(
      (
        db.prepare(`SELECT gen FROM "OauthRefreshToken"`).get() as {
          gen: number
        }
      ).gen,
    ).toBe(1)
  })

  it('second rotation with new token succeeds', async () => {
    const first = await issueTokens(testParams, config)
    const second = await rotated(first.refreshToken)
    const third = await rotated(second)
    expect(third).not.toBe(second)
    expect(rowCount()).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// TC-RT-03: Reuse detection — a used token revokes the whole family, for as long
// as the family lives (R23-S1: the sweep must not remove its evidence)
// ---------------------------------------------------------------------------
describe('TC-RT-03: reuse detection revokes family', () => {
  it('returns null and deletes the family when a used token is replayed outside the grace window', async () => {
    vi.useFakeTimers()
    const first = await issueTokens(testParams, config)
    await rotate(first.refreshToken)
    vi.advanceTimersByTime(ROTATION_GRACE_MS + 1000)

    expect(await rotate(first.refreshToken)).toBeNull()
    expect(rowCount()).toBe(0)
  })

  it('R23-S1: a thief who rotates first, after other rotations and sweeps, cannot keep the family', async () => {
    vi.useFakeTimers()
    const victim = await issueTokens(testParams, config)
    const t1 = victim.refreshToken

    // The attacker steals T1 and rotates it first.
    const t2 = await rotated(t1)
    vi.advanceTimersByTime(ROTATION_GRACE_MS * 3)
    // Another user's login rotates and another login is issued: the sweeps run.
    const other = await issueTokens({ ...testParams, userId: 'user-2' }, config)
    await rotated(other.refreshToken)
    // The attacker rotates again, more than 10 s after the first rotation.
    const t3 = await rotated(t2)
    vi.advanceTimersByTime(ROTATION_GRACE_MS * 3)

    // The victim presents T1: reuse, the family dies and the attacker's token with it.
    expect(await rotate(t1)).toBeNull()
    expect(await rotate(t3)).toBeNull()
    expect(rowCount()).toBe(1) // only user-2's login remains
  })

  it('still detects reuse of the first token after 100 rotations', async () => {
    vi.useFakeTimers()
    const first = await issueTokens(testParams, config)
    let token = first.refreshToken
    for (let i = 0; i < 100; i++) {
      token = await rotated(token)
      vi.advanceTimersByTime(ROTATION_GRACE_MS + 1000)
    }
    expect(await rotate(first.refreshToken)).toBeNull()
    expect(await rotate(token)).toBeNull()
  })

  it('treats a token of a generation older than the grace burst as reuse even right after a rotation', async () => {
    vi.useFakeTimers()
    const a = (await issueTokens(testParams, config)).refreshToken
    const b = await rotated(a)
    vi.advanceTimersByTime(ROTATION_GRACE_MS * 6)
    await rotated(b)
    vi.advanceTimersByTime(1000)
    expect(await rotate(a)).toBeNull()
    expect(rowCount()).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// TC-RT-04: Expiry — expired token returns null
// ---------------------------------------------------------------------------
describe('TC-RT-04: expired refresh token returns null', () => {
  it('returns null when the stored token is already expired', async () => {
    const expiredConfig: OAuthConfig = { ...config, refreshTokenTtl: -1 }
    const result = await issueTokens(testParams, expiredConfig)
    expect(await rotate(result.refreshToken)).toBeNull()
  })

  it('deletes an expired family when its token is presented', async () => {
    vi.useFakeTimers()
    const result = await issueTokens(testParams, config)
    vi.advanceTimersByTime(config.refreshTokenTtl * 1000 + 1000)
    expect(await rotate(result.refreshToken)).toBeNull()
    expect(rowCount()).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// TC-RT-05/06: client_id mismatch, unknown, forged tokens
// ---------------------------------------------------------------------------
describe('TC-RT-05: client_id mismatch returns null', () => {
  it('returns null and keeps the family when the client_id does not match', async () => {
    const result = await issueTokens(testParams, config)
    expect(await rotate(result.refreshToken, 'evil-client')).toBeNull()
    expect(rowCount()).toBe(1)
    expect(await rotate(result.refreshToken)).not.toBeNull()
  })
})

describe('TC-RT-06: unknown or forged tokens return null', () => {
  it('returns null for a token that was never issued', async () => {
    expect(await rotate('not-a-real-token')).toBeNull()
  })

  it('returns null for a token with a wrong mac, a higher generation, or another family id', async () => {
    const result = await issueTokens(testParams, config)
    const [v, family, gen, mac] = result.refreshToken.split('.')
    const flipped = mac.slice(0, -1) + (mac.endsWith('A') ? 'B' : 'A')
    expect(await rotate(`${v}.${family}.${gen}.${flipped}`)).toBeNull()
    expect(await rotate(`${v}.${family}.1.${mac}`)).toBeNull()
    expect(
      await rotate(`${v}.00000000-0000-4000-8000-000000000000.${gen}.${mac}`),
    ).toBeNull()
    expect(await rotate(`${v}.${family}.${gen}`)).toBeNull()
    expect(await rotate(`${v}.${family}.${gen}.${mac}.x`)).toBeNull()
    // The real token still works: none of the above touched the family.
    expect(await rotate(result.refreshToken)).not.toBeNull()
  })

  it('does not accept a token signed with another key', async () => {
    const result = await issueTokens(testParams, config)
    vi.stubEnv('OAUTH_REFRESH_KEY', 'z'.repeat(48))
    _resetRefreshKeyForTests()
    expect(await rotate(result.refreshToken)).toBeNull()
    vi.stubEnv('OAUTH_REFRESH_KEY', 'k'.repeat(48))
  })
})

describe('refresh key', () => {
  it('refuses a key shorter than 32 characters', () => {
    vi.stubEnv('OAUTH_REFRESH_KEY', 'short')
    _resetRefreshKeyForTests()
    expect(() => getRefreshKey()).toThrow(/at least 32/)
    vi.stubEnv('OAUTH_REFRESH_KEY', 'k'.repeat(48))
  })
})

// ---------------------------------------------------------------------------
// TC-RT-07: the family id is kept through rotation
// ---------------------------------------------------------------------------
describe('TC-RT-07: familyId propagation', () => {
  it('rotated token names the original family', async () => {
    const first = await issueTokens(testParams, config)
    const second = await rotated(first.refreshToken)
    expect(second.split('.')[1]).toBe(first.refreshToken.split('.')[1])
  })
})

// ---------------------------------------------------------------------------
// TC-RT-08: revokeRefreshToken revokes the entire family
// ---------------------------------------------------------------------------
describe('TC-RT-08: revokeRefreshToken family revocation', () => {
  it('deletes the family, and any generation of the chain revokes it', async () => {
    vi.useFakeTimers()
    const first = await issueTokens(testParams, config)
    const second = await rotated(first.refreshToken)
    vi.advanceTimersByTime(ROTATION_GRACE_MS + 1000)
    const other = await issueTokens({ ...testParams, userId: 'user-2' }, config)

    // The oldest token of the chain revokes the family, and so would the newest.
    expect(revokeRefreshToken(first.refreshToken, 'mcp-claude')).toBe(true)
    expect(rowCount()).toBe(1)
    expect(await rotate(second)).toBeNull()
    expect(await rotate(other.refreshToken)).not.toBeNull()
  })

  it('returns false for an unknown token or a wrong mac', async () => {
    expect(revokeRefreshToken('ghost-token', 'mcp-claude')).toBe(false)
    const first = await issueTokens(testParams, config)
    const [v, family, gen, mac] = first.refreshToken.split('.')
    expect(
      revokeRefreshToken(
        `${v}.${family}.${gen}.${'A'.repeat(43)}`,
        'mcp-claude',
      ),
    ).toBe(false)
    expect(revokeRefreshToken(`${v}.${family}.${gen}`, 'mcp-claude')).toBe(
      false,
    )
    expect(mac).toBeTruthy()
    expect(rowCount()).toBe(1)
  })

  it('returns false for client_id mismatch (no revocation)', async () => {
    const first = await issueTokens(testParams, config)
    expect(revokeRefreshToken(first.refreshToken, 'wrong-client')).toBe(false)
    expect(rowCount()).toBe(1)
  })
})

// ---------------------------------------------------------------------------
// TC-RR: oauth-refresh-rotation-race — idempotent-replay grace window
// ---------------------------------------------------------------------------
describe('TC-RR-01: concurrent replay within the grace window', () => {
  it('returns the same refresh token to both callers and leaves the family intact', async () => {
    const first = await issueTokens(testParams, config)
    const [a, b] = await Promise.all([
      rotate(first.refreshToken),
      rotate(first.refreshToken),
    ])
    expect(a).not.toBeNull()
    expect(b).not.toBeNull()
    expect(a!.refreshToken).toBe(b!.refreshToken)
    expect(a!.accessToken).toBeTruthy()
    expect(b!.accessToken).toBeTruthy()
    expect(rowCount()).toBe(1)
    // The pair both callers hold is the family's current token.
    expect(await rotate(a!.refreshToken)).not.toBeNull()
  })

  it('answers five concurrent refreshes with one token', async () => {
    const first = await issueTokens(testParams, config)
    const all = await Promise.all(
      [1, 2, 3, 4, 5].map(() => rotate(first.refreshToken)),
    )
    expect(new Set(all.map((r) => r!.refreshToken)).size).toBe(1)
  })
})

describe('TC-RR-02: replay after the grace window expires still revokes the family', () => {
  it('returns null and deletes the family', async () => {
    vi.useFakeTimers()
    const first = await issueTokens(testParams, config)
    expect(await rotate(first.refreshToken)).not.toBeNull()
    vi.advanceTimersByTime(ROTATION_GRACE_MS + 1000)
    expect(await rotate(first.refreshToken)).toBeNull()
    expect(rowCount()).toBe(0)
  })
})

describe('TC-RR-03: the grace answer needs no memory of the process', () => {
  it('a replay in the window is answered from the stored row alone', async () => {
    const first = await issueTokens(testParams, config)
    const winner = await rotate(first.refreshToken)
    _resetRefreshKeyForTests() // a restart: the key is read again, nothing else is kept
    const again = await rotate(first.refreshToken)
    expect(again!.refreshToken).toBe(winner!.refreshToken)
  })
})

describe('TC-RR-04: client_id mismatch is enforced on the grace path', () => {
  it('rotate A→B, then replay stale A with another client_id inside the window: returns null and revokes the family', async () => {
    const first = await issueTokens(testParams, config)
    expect(await rotate(first.refreshToken)).not.toBeNull()
    expect(await rotate(first.refreshToken, 'evil-client')).toBeNull()
    expect(rowCount()).toBe(0)
  })
})

describe('TC-RR-06: a straggler holding an older token of the same burst gets the live token', () => {
  it('A→B, B→C, replay stale A within grace: receives C, a token that rotates', async () => {
    const a = (await issueTokens(testParams, config)).refreshToken
    const b = await rotated(a)
    const c = await rotated(b)
    const straggler = await rotate(a)
    expect(straggler!.refreshToken).toBe(c)
    expect(await rotate(straggler!.refreshToken)).not.toBeNull()
  })

  it('a chain of more rotations than any replay walk is still served the current token', async () => {
    const a = (await issueTokens(testParams, config)).refreshToken
    let current = a
    for (let i = 0; i < 12; i++) current = await rotated(current)
    expect((await rotate(a))!.refreshToken).toBe(current)
  })
})

// ---------------------------------------------------------------------------
// Legacy tokens (stored by hash, one row per token): accepted until they expire,
// converted by their first rotation, reuse still detected.
// ---------------------------------------------------------------------------
describe('legacy refresh tokens', () => {
  it('a legacy token rotates into the new format and keeps its family', async () => {
    const legacy = _insertLegacyRefreshTokenForTests(testParams, config)
    const next = await rotated(legacy)
    expect(next).toMatch(/^v1\.[0-9a-f-]{36}\.1\./)
    expect(await rotate(next)).not.toBeNull()
    const rows = db
      .prepare(
        `SELECT rotated, gen FROM "OauthRefreshToken" ORDER BY rotated DESC`,
      )
      .all() as Array<{ rotated: number; gen: number | null }>
    expect(rows).toEqual([
      { rotated: 1, gen: null },
      { rotated: 0, gen: 2 },
    ])
  })

  it('theft of a legacy token: the thief rotates first, the victim replays after the window, the family dies', async () => {
    vi.useFakeTimers()
    const legacy = _insertLegacyRefreshTokenForTests(testParams, config)
    const stolenRotation = await rotated(legacy)
    vi.advanceTimersByTime(ROTATION_GRACE_MS * 3)
    const other = await issueTokens({ ...testParams, userId: 'user-2' }, config)
    await rotated(other.refreshToken)
    const thiefNext = await rotated(stolenRotation)

    expect(await rotate(legacy)).toBeNull()
    expect(await rotate(thiefNext)).toBeNull()
  })

  it('a legacy token replayed inside the window is answered with the new token', async () => {
    const legacy = _insertLegacyRefreshTokenForTests(testParams, config)
    const winner = await rotate(legacy)
    const loser = await rotate(legacy)
    expect(loser!.refreshToken).toBe(winner!.refreshToken)
  })

  it('a legacy token of another client or an expired one is refused', async () => {
    const legacy = _insertLegacyRefreshTokenForTests(testParams, config)
    expect(await rotate(legacy, 'evil-client')).toBeNull()
    vi.useFakeTimers()
    vi.advanceTimersByTime(config.refreshTokenTtl * 1000 + 1000)
    expect(await rotate(legacy)).toBeNull()
  })

  it('revoking with a legacy token or any later generation ends the family', async () => {
    const legacy = _insertLegacyRefreshTokenForTests(testParams, config)
    const next = await rotated(legacy)
    expect(revokeRefreshToken(legacy, 'mcp-claude')).toBe(true)
    expect(rowCount()).toBe(0)
    expect(await rotate(next)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Absolute lifetime
// ---------------------------------------------------------------------------
describe('a family ends 90 days after it began', () => {
  it('refuses a family that refreshes every day, once it is older than 90 days', async () => {
    vi.useFakeTimers()
    const weekConfig = { ...config, refreshTokenTtl: 7 * 24 * 3600 }
    let token = (await issueTokens(testParams, weekConfig)).refreshToken
    let day = 0
    for (; day < 89; day++) {
      vi.advanceTimersByTime(DAY_MS)
      const next = await rotateRefreshToken(token, 'mcp-claude', weekConfig)
      expect(next).not.toBeNull()
      token = next!.refreshToken
    }
    vi.advanceTimersByTime(MAX_FAMILY_LIFETIME_MS - 89 * DAY_MS + 1000)
    expect(await rotateRefreshToken(token, 'mcp-claude', weekConfig)).toBeNull()
    expect(rowCount()).toBe(0)
  })
})

describe('the grace window does not slide', () => {
  it('a token superseded at 0 s is reuse at 15 s even if the client rotated again at 9 s', async () => {
    vi.useFakeTimers()
    const a = (await issueTokens(testParams, config)).refreshToken
    const b = await rotated(a)
    vi.advanceTimersByTime(9000)
    await rotated(b)
    vi.advanceTimersByTime(6000)
    expect(await rotate(a)).toBeNull()
    expect(rowCount()).toBe(0)
  })
})

describe('families of one CIMD app are capped together', () => {
  it('counts every client_id under one origin as one app', async () => {
    vi.useFakeTimers()
    for (let i = 0; i < MAX_FAMILIES_PER_USER_CLIENT + 5; i++) {
      await issueTokens(
        {
          ...testParams,
          clientId: `https://app.example/login-${i}/client.json`,
        },
        config,
      )
      vi.advanceTimersByTime(10)
    }
    expect(rowCount()).toBe(MAX_FAMILIES_PER_USER_CLIENT)
  })
})

describe('a family older than 90 days is refused whatever its refresh expiry says', () => {
  it('refuses a token whose family began more than 90 days ago', async () => {
    const result = await issueTokens(testParams, config)
    db.prepare(`UPDATE "OauthRefreshToken" SET familyCreatedAt = ?`).run(
      Date.now() - MAX_FAMILY_LIFETIME_MS - 1000,
    )
    expect(await rotate(result.refreshToken)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Rows per (user, client) are bounded
// ---------------------------------------------------------------------------
describe('families per user and client are capped', () => {
  it('ends the oldest family when one more than the cap is issued', async () => {
    vi.useFakeTimers()
    const tokens: Array<string> = []
    for (let i = 0; i < MAX_FAMILIES_PER_USER_CLIENT + 2; i++) {
      tokens.push((await issueTokens(testParams, config)).refreshToken)
      vi.advanceTimersByTime(10)
    }
    expect(rowCount()).toBe(MAX_FAMILIES_PER_USER_CLIENT)
    expect(await rotate(tokens[0])).toBeNull()
    expect(await rotate(tokens[tokens.length - 1])).not.toBeNull()
    // Another user's logins are not counted.
    await issueTokens({ ...testParams, userId: 'user-2' }, config)
    expect(rowCount()).toBe(MAX_FAMILIES_PER_USER_CLIENT + 1)
  })
})

// ---------------------------------------------------------------------------
// peekRefreshToken and listRefreshClients
// ---------------------------------------------------------------------------
describe('peekRefreshToken', () => {
  it('reports what a token would do, matching rotateRefreshToken', async () => {
    vi.useFakeTimers()
    const a = (await issueTokens(testParams, config)).refreshToken
    expect(peekRefreshToken(a, 'mcp-claude')?.kind).toBe('live')
    expect(peekRefreshToken(a, 'other')).toBeNull()
    expect(peekRefreshToken('junk', 'mcp-claude')).toBeNull()
    const b = await rotated(a)
    expect(peekRefreshToken(b, 'mcp-claude')?.kind).toBe('live')
    expect(peekRefreshToken(a, 'mcp-claude')?.kind).toBe('replay')
    vi.advanceTimersByTime(ROTATION_GRACE_MS + 1000)
    expect(peekRefreshToken(a, 'mcp-claude')?.kind).toBe('reuse')
    expect(peekRefreshToken(b, 'mcp-claude')).toMatchObject({
      userId: 'user-1',
    })
  })
})

describe('listRefreshClients', () => {
  it('lists one entry per client for a user', async () => {
    await issueTokens(testParams, config)
    await issueTokens(testParams, config)
    await issueTokens({ ...testParams, clientId: 'mcp-other' }, config)
    await issueTokens({ ...testParams, userId: 'user-2' }, config)
    const listed = listRefreshClients('user-1')
    expect(listed.map((l) => l.clientId).sort()).toEqual([
      'mcp-claude',
      'mcp-other',
    ])
    expect(listed[0].scope).toBe('whiteboard')
  })
})

describe('every generation gets its own grace window (R24-1)', () => {
  it('B superseded at t0+4 s is answered at t0+11 s, though A (superseded at t0) is reuse', async () => {
    vi.useFakeTimers()
    const a = (await issueTokens(testParams, config)).refreshToken
    const b = await rotated(a)
    vi.advanceTimersByTime(4000)
    const c = await rotated(b)
    vi.advanceTimersByTime(7000)
    expect((await rotate(b))!.refreshToken).toBe(c)
    expect(await rotate(a)).toBeNull()
    expect(rowCount()).toBe(0)
  })

  it('B is reuse once 10 s have passed since it was superseded', async () => {
    vi.useFakeTimers()
    const a = (await issueTokens(testParams, config)).refreshToken
    const b = await rotated(a)
    vi.advanceTimersByTime(4000)
    await rotated(b)
    vi.advanceTimersByTime(ROTATION_GRACE_MS + 1000)
    expect(await rotate(b)).toBeNull()
  })

  it('remembers few generations however often the family rotates', async () => {
    let token = (await issueTokens(testParams, config)).refreshToken
    for (let i = 0; i < 80; i++) token = await rotated(token)
    const row = db
      .prepare(`SELECT superseded FROM "OauthRefreshToken"`)
      .get() as {
      superseded: string
    }
    expect(
      (JSON.parse(row.superseded) as Array<unknown>).length,
    ).toBeLessThanOrEqual(64)
  })

  it('answers the oldest of a 60-rotation burst (two windows of the limiter) inside one grace window (R25-2)', async () => {
    vi.useFakeTimers()
    const first = (await issueTokens(testParams, config)).refreshToken
    let token = first
    let live = first
    for (let i = 0; i < 60; i++) {
      token = await rotated(token)
      live = token
      vi.advanceTimersByTime(100)
    }
    expect((await rotate(first))!.refreshToken).toBe(live)
  })
})

describe('a clock stepped back is not theft (R25-1)', () => {
  it('a rotation stamped 2 s ahead of a clock stepped back 2 s still answers its straggler with the live token', async () => {
    vi.useFakeTimers()
    const a = (await issueTokens(testParams, config)).refreshToken
    vi.advanceTimersByTime(1000)
    const b = await rotated(a)
    vi.setSystemTime(Date.now() - 2000)
    expect((await rotate(a))!.refreshToken).toBe(b)
    expect(rowCount()).toBe(1)
  })

  it('a token superseded in a different clock reading far from now is reuse', async () => {
    vi.useFakeTimers()
    const a = (await issueTokens(testParams, config)).refreshToken
    await rotated(a)
    vi.setSystemTime(Date.now() - ROTATION_GRACE_MS * 3)
    expect(await rotate(a)).toBeNull()
    expect(rowCount()).toBe(0)
  })

  it('a rotation stamped 3 s ahead of a clock stepped back 3 s is still inside the grace (the token was issued 10 s earlier)', async () => {
    vi.useFakeTimers()
    const a = (await issueTokens(testParams, config)).refreshToken
    vi.advanceTimersByTime(ROTATION_GRACE_MS)
    await rotated(a)
    vi.setSystemTime(Date.now() - 3000)
    expect(await rotate(a)).not.toBeNull()
  })
})

describe('the whole token is compared (R24-S7)', () => {
  it('refuses a token whose mac is padded, in standard base64, or has stray characters', async () => {
    const result = await issueTokens(testParams, config)
    const [v, family, gen, mac] = result.refreshToken.split('.')
    const standard = Buffer.from(mac, 'base64url').toString('base64')
    for (const variant of [
      `${mac}=`,
      standard,
      `${mac.slice(0, 5)}!!${mac.slice(5)}`,
    ]) {
      expect(await rotate(`${v}.${family}.${gen}.${variant}`)).toBeNull()
    }
    expect(await rotate(result.refreshToken)).not.toBeNull()
  })
})

describe('an app is matched by its stored key, not by its raw client_id (R24-S1)', () => {
  const RAW_FORMS = [
    'https://evil.example:443/c.json',
    'https://evil.example?c',
    'https://evil.example\\c.json',
    'https://evil.example/c.json',
  ]

  it('revokeGrant ends every login of the app and the cap counts them as one app', async () => {
    const { revokeGrant } = await import('./grants')
    for (const raw of RAW_FORMS) {
      await issueTokens({ ...testParams, clientId: raw }, config)
    }
    // Rows stored before ids had to be canonical carry no appKey: the boot backfill gives them one.
    db.prepare(`UPDATE "OauthRefreshToken" SET appKey = NULL`).run()
    const { backfillRefreshTokenAppKeys } = await import('@/db')
    backfillRefreshTokenAppKeys(db)
    const keys = db
      .prepare(`SELECT DISTINCT appKey FROM "OauthRefreshToken"`)
      .all()
    expect(keys).toEqual([{ appKey: 'https://evil.example' }])
    expect(listRefreshClients('user-1').map((l) => l.clientId)).toEqual([
      'https://evil.example',
    ])
    revokeGrant('user-1', 'https://evil.example')
    expect(rowCount()).toBe(0)
  })

  it('a backfilled row counts toward the cap', async () => {
    vi.useFakeTimers()
    const { backfillRefreshTokenAppKeys } = await import('@/db')
    for (let i = 0; i < MAX_FAMILIES_PER_USER_CLIENT; i++) {
      await issueTokens(
        { ...testParams, clientId: 'https://evil.example:443/c.json' },
        config,
      )
      vi.advanceTimersByTime(10)
    }
    db.prepare(`UPDATE "OauthRefreshToken" SET appKey = NULL`).run()
    backfillRefreshTokenAppKeys(db)
    for (let i = 0; i < 5; i++) {
      await issueTokens(
        { ...testParams, clientId: 'https://evil.example/c.json' },
        config,
      )
      vi.advanceTimersByTime(10)
    }
    expect(rowCount()).toBe(MAX_FAMILIES_PER_USER_CLIENT)
  })

  it('keeps static and DCR ids as their own key', async () => {
    const { backfillRefreshTokenAppKeys } = await import('@/db')
    await issueTokens(testParams, config)
    db.prepare(`UPDATE "OauthRefreshToken" SET appKey = NULL`).run()
    backfillRefreshTokenAppKeys(db)
    expect(db.prepare(`SELECT appKey FROM "OauthRefreshToken"`).get()).toEqual({
      appKey: 'mcp-claude',
    })
  })
})

describe('a rotation that straddles an upgrade keeps its grace (R25 ruling)', () => {
  it('a row from a build with no superseded list answers the previous generation for the rest of the window', async () => {
    vi.useFakeTimers()
    const a = (await issueTokens(testParams, config)).refreshToken
    const b = await rotated(a)
    // The shape an older build left: moved on, rotatedAt set, no list.
    db.prepare(
      `UPDATE "OauthRefreshToken" SET superseded = NULL, rotatedAt = ?`,
    ).run(Date.now())
    const { carryOverRotationGrace } = await import('@/db')
    carryOverRotationGrace(db)
    carryOverRotationGrace(db)
    vi.advanceTimersByTime(3000)
    expect((await rotate(a))!.refreshToken).toBe(b)
    expect(rowCount()).toBe(1)
  })

  it('leaves a row with a list, and a row never rotated, alone', async () => {
    const a = (await issueTokens(testParams, config)).refreshToken
    const { carryOverRotationGrace } = await import('@/db')
    const read = () =>
      db.prepare(`SELECT gen, superseded FROM "OauthRefreshToken"`).get()
    const fresh = read()
    carryOverRotationGrace(db)
    expect(read()).toEqual(fresh)
    await rotated(a)
    const before = db
      .prepare(`SELECT superseded FROM "OauthRefreshToken"`)
      .get()
    carryOverRotationGrace(db)
    expect(
      db.prepare(`SELECT superseded FROM "OauthRefreshToken"`).get(),
    ).toEqual(before)
  })
})
