// @vitest-environment node
// src/routes/oauth/register.test.ts
// Unit tests for the /oauth/register DCR endpoint's rate limiter and its
// underlying registration path (AC4). Mirrors the collab-token.test.ts
// pattern of testing exported handler-support functions directly.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  NETWORK_REGISTRATION_BURST,
  NETWORK_REGISTRATION_REFILL_MS,
  Route,
  _resetIpRateLimitForTests,
  checkIpRateLimit,
  isDcrEnabled,
} from './register'
import {
  EVICTION_MIN_AGE_MS,
  HARD_MAX_UNUSED_CLIENTS,
  MAX_UNUSED_CLIENTS,
  _resetClientStoreForTests,
  getClient,
  markAuthorized,
  markSeen,
  registerClient,
} from '@/lib/oauth/clients'
import { db } from '@/db'
import { redirectUriAllowed } from '@/lib/oauth/config'

beforeEach(() => {
  _resetIpRateLimitForTests()
  _resetClientStoreForTests()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('checkIpRateLimit (per-IP fixed window)', () => {
  it('allows requests under the limit', () => {
    for (let i = 0; i < 10; i++) {
      expect(checkIpRateLimit('1.2.3.4')).toBe(true)
    }
  })

  it('rejects the request once the per-IP limit is exceeded', () => {
    for (let i = 0; i < 10; i++) {
      checkIpRateLimit('5.6.7.8')
    }
    expect(checkIpRateLimit('5.6.7.8')).toBe(false)
  })

  it('tracks separate IPs independently', () => {
    for (let i = 0; i < 10; i++) {
      checkIpRateLimit('9.9.9.9')
    }
    expect(checkIpRateLimit('9.9.9.9')).toBe(false)
    expect(checkIpRateLimit('1.1.1.1')).toBe(true)
  })
})

describe('registration is limited per network and bounded by eviction (R20-S2)', () => {
  const PROXY = '10.89.0.254'
  const post = (
    Route.options.server as unknown as {
      handlers: {
        POST: (ctx: { request: Request }) => Promise<Response>
      }
    }
  ).handlers.POST
  /** A registration that reached the app through the trusted proxy for <client>. */
  const register = (client: string) => {
    const request = new Request('http://localhost/oauth/register', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': client,
      },
      body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:9/cb'] }),
    })
    Object.defineProperty(request, 'ip', { value: PROXY })
    return post({ request })
  }
  const unusedRows = () =>
    (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM "OauthClient" WHERE lastAuthorizedAt IS NULL`,
        )
        .get() as { n: number }
    ).n

  beforeEach(() => {
    vi.stubEnv('TRUSTED_PROXY_IPS', PROXY)
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('one IPv6 /48 cannot register more than its bucket, however many /64s it uses', async () => {
    for (let i = 0; i < NETWORK_REGISTRATION_BURST; i++) {
      const res = await register(`2001:db8:abcd:${(i + 1).toString(16)}::1`)
      expect(res.status).toBe(201)
    }
    const over = await register('2001:db8:abcd:ffff::1')
    expect(over.status).toBe(429)
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(Number(over.headers.get('retry-after'))).toBeLessThanOrEqual(180)
    expect(over.headers.get('content-type')).toBe('application/json')
    expect((await register('2001:db8:abce::1')).status).toBe(201)
  })

  // R7-3: the name is the caller's text; it must not start a line of its own.
  it('logs the client name on one line, whatever it holds', async () => {
    const req = new Request('http://localhost/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: ['http://127.0.0.1:9/cb'],
        client_name: 'x\n[auth] User logged in: forged',
      }),
    })
    Object.defineProperty(req, 'ip', { value: '203.0.113.99' })
    expect((await post({ request: req })).status).toBe(201)

    const line = String(vi.mocked(console.log).mock.calls.at(-1)?.[0])
    expect(line).toContain('User logged in: forged')
    expect(line).not.toContain('\n')
  })

  it('one IPv4 /24 shares a bucket, and another /24 does not', async () => {
    for (let i = 0; i < NETWORK_REGISTRATION_BURST; i++) {
      expect((await register(`198.51.100.${i + 1}`)).status).toBe(201)
    }
    expect((await register('198.51.100.200')).status).toBe(429)
    expect((await register('198.51.101.1')).status).toBe(201)
  })

  it('a locked-out network gets a pass one refill (3 minutes) later, not an hour later (R21-S2)', async () => {
    vi.useFakeTimers()
    try {
      for (let i = 0; i < NETWORK_REGISTRATION_BURST; i++) {
        expect((await register('198.51.100.1')).status).toBe(201)
      }
      // The per-IP limit (10 a minute) is a separate key space; stay under it.
      const denied = await register('198.51.100.2')
      expect(denied.status).toBe(429)
      expect(Number(denied.headers.get('retry-after'))).toBeLessThanOrEqual(180)
      vi.advanceTimersByTime(NETWORK_REGISTRATION_REFILL_MS + 1000)
      expect((await register('198.51.100.3')).status).toBe(201)
      expect((await register('198.51.100.4')).status).toBe(429)
    } finally {
      vi.useRealTimers()
    }
  })

  it('warns once when a private network hits its limit and TRUSTED_PROXY_IPS is unset, and not when it is set (R21-S2)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // Set: the key is a client the proxy named, so there is nothing to warn about.
    for (let i = 0; i <= NETWORK_REGISTRATION_BURST; i++) {
      await register('10.20.30.40')
    }
    expect(warn).not.toHaveBeenCalled()

    vi.stubEnv('TRUSTED_PROXY_IPS', '')
    const request = () => {
      const req = new Request('http://localhost/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:9/cb'] }),
      })
      Object.defineProperty(req, 'ip', { value: '172.17.0.1' })
      return post({ request: req })
    }
    // The per-IP limit is 10 a minute, so stop at the first network refusal.
    for (let i = 0; i < NETWORK_REGISTRATION_BURST + 1; i++) await request()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toMatch(/TRUSTED_PROXY_IPS/)
    _resetIpRateLimitForTests()
    warn.mockClear()
    for (let i = 0; i < NETWORK_REGISTRATION_BURST + 1; i++) await request()
    expect(warn).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 2; i++) await request()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('does not warn for a public network that hits its limit', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubEnv('TRUSTED_PROXY_IPS', '')
    for (let i = 0; i < NETWORK_REGISTRATION_BURST + 1; i++) {
      const req = new Request('http://localhost/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:9/cb'] }),
      })
      Object.defineProperty(req, 'ip', { value: '198.51.100.9' })
      await post({ request: req })
    }
    expect(warn).not.toHaveBeenCalled()
  })

  /** Makes every stored row old enough to evict (see EVICTION_MIN_AGE_MS). */
  const ageRows = () =>
    db
      .prepare(`UPDATE "OauthClient" SET createdAt = createdAt - ?`)
      .run(EVICTION_MIN_AGE_MS + 1000)

  it('a flood from many networks never makes a fresh registration fail, and stored unused rows stay at the cap', async () => {
    for (let i = 0; i < MAX_UNUSED_CLIENTS + 40; i++) {
      registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    }
    ageRows()
    registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    expect(unusedRows()).toBe(MAX_UNUSED_CLIENTS)
    for (let n = 0; n < 60; n++) {
      expect((await register(`203.0.${n}.9`)).status).toBe(201)
    }
    expect(unusedRows()).toBeLessThanOrEqual(MAX_UNUSED_CLIENTS)
    const fresh = await register('192.0.2.77')
    expect(fresh.status).toBe(201)
    const { client_id } = (await fresh.json()) as { client_id: string }
    expect(getClient(client_id)).not.toBeNull()
  })

  it('evicts the oldest unused client first', () => {
    const first = registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    for (let i = 0; i < MAX_UNUSED_CLIENTS - 1; i++) {
      registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    }
    ageRows()
    expect(getClient(first.clientId)).not.toBeNull()
    const last = registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    expect(getClient(first.clientId)).toBeNull()
    expect(getClient(last.clientId)).not.toBeNull()
  })

  it('never evicts a client that was authorized, however old, and its grant and token stay', () => {
    const authorized = registerClient({
      redirectUris: ['http://127.0.0.1:9/cb'],
    })
    // What consent approval does: the grant and lastAuthorizedAt are written together.
    db.prepare(
      `INSERT INTO "OauthGrant" (userId, clientId, scope) VALUES ('u1', ?, 'whiteboard')`,
    ).run(authorized.clientId)
    markAuthorized(authorized.clientId)
    db.prepare(
      `INSERT INTO "OauthRefreshToken" (tokenHash, familyId, userId, clientId, scope, resource, expiresAt)
       VALUES ('h1', 'f1', 'u1', ?, 'whiteboard', 'r', 9999999999999)`,
    ).run(authorized.clientId)
    for (let i = 0; i < MAX_UNUSED_CLIENTS * 2; i++) {
      registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
      if (i % 500 === 0) ageRows()
    }
    expect(getClient(authorized.clientId)).not.toBeNull()
    db.prepare(`DELETE FROM "OauthGrant" WHERE userId = 'u1'`).run()
    db.prepare(`DELETE FROM "OauthRefreshToken" WHERE tokenHash = 'h1'`).run()
  })

  it('never evicts a row opened at /authorize within the minimum age or a row younger than it, only an idle old one (R21-S3)', () => {
    const idle = registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    const opened = registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    ageRows()
    markSeen(opened.clientId)
    for (let i = 0; i < MAX_UNUSED_CLIENTS * 2; i++) {
      registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    }
    expect(getClient(idle.clientId)).toBeNull()
    expect(getClient(opened.clientId)).not.toBeNull()
    // Young rows are kept even though the table is over the cap.
    expect(unusedRows()).toBeGreaterThan(MAX_UNUSED_CLIENTS)
  })

  it('evicts in one cheap query: 1,000 unused rows and 20,000 refresh tokens (R21-S1)', () => {
    const tokens = db.prepare(
      `INSERT INTO "OauthRefreshToken" (tokenHash, familyId, userId, clientId, scope, resource, expiresAt)
       VALUES (?, 'f', 'u1', 'someone-else', 'whiteboard', 'r', 9999999999999)`,
    )
    db.exec('BEGIN')
    for (let i = 0; i < 20_000; i++) tokens.run(`h${i}`)
    db.exec('COMMIT')
    for (let i = 0; i < MAX_UNUSED_CLIENTS; i++) {
      registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    }
    ageRows()
    const started = performance.now()
    for (let i = 0; i < 20; i++) {
      registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    }
    const perCall = (performance.now() - started) / 20
    db.prepare(`DELETE FROM "OauthRefreshToken" WHERE userId = 'u1'`).run()
    // About 1.2 s a call with the old correlated query; a few ms now.
    expect(perCall).toBeLessThan(100)
  })
})

describe('registration errors share one response builder (R20-6)', () => {
  const post = (
    Route.options.server as unknown as {
      handlers: {
        POST: (ctx: { request: Request }) => Promise<Response>
      }
    }
  ).handlers.POST
  const request = (ip: string) => {
    const req = new Request('http://localhost/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:9/cb'] }),
    })
    Object.defineProperty(req, 'ip', { value: ip })
    return req
  }

  it('answers a disabled endpoint with the standard JSON error and no-store', async () => {
    vi.stubEnv('OAUTH_ALLOW_DCR', 'false')
    const res = await post({ request: request('192.0.2.1') })
    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({
      error: 'not_found',
      error_description: 'Dynamic client registration is disabled.',
    })
  })

  it('answers the per-IP limit with Retry-After 60', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    for (let i = 0; i < 10; i++) await post({ request: request('192.0.2.2') })
    const res = await post({ request: request('192.0.2.2') })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('60')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(((await res.json()) as { error: string }).error).toBe(
      'too_many_requests',
    )
    vi.restoreAllMocks()
  })
})
describe('redirect_uris validation reuses redirectUriAllowed (AC4)', () => {
  it('accepts a loopback-http redirect_uri', () => {
    expect(
      redirectUriAllowed(
        ['http://127.0.0.1:8080/callback'],
        'http://127.0.0.1:8080/callback',
      ),
    ).toBe(true)
  })

  it('rejects a non-loopback http redirect_uri', () => {
    expect(
      redirectUriAllowed(['http://evil.example/cb'], 'http://evil.example/cb'),
    ).toBe(false)
  })

  it('rejects a javascript: redirect_uri (W1 fix)', () => {
    expect(
      redirectUriAllowed(['javascript:alert(1)'], 'javascript:alert(1)'),
    ).toBe(false)
  })

  it('rejects a data: redirect_uri (W1 fix)', () => {
    expect(
      redirectUriAllowed(
        ['data:text/html,<script>alert(1)</script>'],
        'data:text/html,<script>alert(1)</script>',
      ),
    ).toBe(false)
  })
})

describe('registerClient -> getClient round trip via the DCR store (AC4)', () => {
  it('register returns a public client with no client_secret, persisted for later /authorize + /token lookups', () => {
    const client = registerClient({
      redirectUris: ['http://127.0.0.1:8080/callback'],
      clientName: 'Test Client',
    })

    expect(client.clientId).toBeTruthy()
    expect(client.tokenEndpointAuthMethod).toBe('none')
    expect(
      (client as unknown as Record<string, unknown>).client_secret,
    ).toBeUndefined()

    // Simulates the AS restarting and a later /authorize or /token call
    // resolving the same client by clientId.
    const resolved = getClient(client.clientId)
    expect(resolved).not.toBeNull()
    expect(resolved?.redirectUris).toEqual(['http://127.0.0.1:8080/callback'])
    // BLOCKER fix (2026-07-18): DCR rows are always untrusted; /authorize
    // refuses them outright rather than auto-approving.
    expect(resolved?.trusted).toBe(false)
  })
})

describe('isDcrEnabled: DCR kill switch (mcp-oauth-dcr-consent, on by default)', () => {
  it('is enabled when OAUTH_ALLOW_DCR is unset', () => {
    vi.stubEnv('OAUTH_ALLOW_DCR', '')
    expect(isDcrEnabled()).toBe(true)
  })

  it('is enabled for any value other than the exact string "false"', () => {
    vi.stubEnv('OAUTH_ALLOW_DCR', '1')
    expect(isDcrEnabled()).toBe(true)
    vi.stubEnv('OAUTH_ALLOW_DCR', 'yes')
    expect(isDcrEnabled()).toBe(true)
    vi.stubEnv('OAUTH_ALLOW_DCR', 'true')
    expect(isDcrEnabled()).toBe(true)
  })

  it('is disabled only when OAUTH_ALLOW_DCR is exactly "false"', () => {
    vi.stubEnv('OAUTH_ALLOW_DCR', 'false')
    expect(isDcrEnabled()).toBe(false)
  })
})

describe('stored clients have a hard ceiling (R22-S3)', () => {
  const unused = () =>
    (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM "OauthClient" WHERE lastAuthorizedAt IS NULL`,
        )
        .get() as { n: number }
    ).n

  it('a flood of young registrations never leaves more than the ceiling, oldest evicted first', () => {
    const first = registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    for (let i = 0; i < HARD_MAX_UNUSED_CLIENTS + 200; i++) {
      registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    }
    expect(unused()).toBe(HARD_MAX_UNUSED_CLIENTS)
    expect(getClient(first.clientId)).toBeNull()
  })

  it('markSeen stamps once, so opening a client again does not keep its row young', () => {
    const c = registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    markSeen(c.clientId)
    const stamp = () =>
      (
        db
          .prepare(`SELECT lastSeenAt FROM "OauthClient" WHERE clientId = ?`)
          .get(c.clientId) as { lastSeenAt: number }
      ).lastSeenAt
    const first = stamp()
    db.prepare(`UPDATE "OauthClient" SET lastSeenAt = ?`).run(first - 5000)
    markSeen(c.clientId)
    expect(stamp()).toBe(first - 5000)
  })

  it('refuses more than 10 grant_types or response_types', async () => {
    const post = (
      Route.options.server as unknown as {
        handlers: { POST: (ctx: { request: Request }) => Promise<Response> }
      }
    ).handlers.POST
    const req = new Request('http://localhost/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: ['http://127.0.0.1:9/cb'],
        grant_types: Array.from({ length: 11 }, () => 'refresh_token'),
      }),
    })
    Object.defineProperty(req, 'ip', { value: '192.0.2.50' })
    expect((await post({ request: req })).status).toBe(400)
  })
})

describe('the orphan sweep leaves open-CIMD grants alone (R22-S6)', () => {
  const grantFor = (clientId: string) =>
    db
      .prepare(
        `INSERT INTO "OauthGrant" (userId, clientId, scope) VALUES ('u1', ?, 'whiteboard')`,
      )
      .run(clientId)
  const tokenFor = (hash: string, clientId: string) =>
    db
      .prepare(
        `INSERT INTO "OauthRefreshToken" (tokenHash, familyId, userId, clientId, scope, resource, expiresAt)
         VALUES (?, ?, 'u1', ?, 'whiteboard', 'r', 9999999999999)`,
      )
      .run(hash, hash, clientId)
  const count = (table: string, clientId: string) =>
    (
      db
        .prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE clientId = ?`)
        .get(clientId) as { n: number }
    ).n

  afterEach(() => {
    db.prepare(`DELETE FROM "OauthGrant"`).run()
    db.prepare(`DELETE FROM "OauthRefreshToken"`).run()
  })

  it('keeps the grant and token of an open-CIMD client (stored under its origin) when a client registers', () => {
    const origin = 'https://cimd.example'
    grantFor(origin)
    tokenFor('h-cimd', origin)
    registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    expect(count('OauthGrant', origin)).toBe(1)
    expect(count('OauthRefreshToken', origin)).toBe(1)
  })

  it('keeps the grant of a static client, and removes grant and token of a removed DCR client', () => {
    const removed = 'a'.repeat(32)
    grantFor('mcp-claude')
    grantFor(removed)
    tokenFor('h-removed', removed)
    registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    expect(count('OauthGrant', 'mcp-claude')).toBe(1)
    expect(count('OauthGrant', removed)).toBe(0)
    expect(count('OauthRefreshToken', removed)).toBe(0)
  })

  it('keeps the grant of a static client whose id looks like a DCR id', () => {
    const id = 'b'.repeat(32)
    vi.stubEnv(
      'OAUTH_ALLOWED_CLIENTS',
      JSON.stringify([
        { clientId: id, name: 's', redirectUris: ['https://a.example/cb'] },
      ]),
    )
    grantFor(id)
    registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    expect(count('OauthGrant', id)).toBe(1)
  })

  it('registers with one bad OAUTH_ALLOWED_CLIENTS entry (no string clientId, a quote in an id): the bad entry is ignored, the good ones count (R23-3)', () => {
    const quoted = "c'c".padEnd(32, 'c')
    vi.stubEnv(
      'OAUTH_ALLOWED_CLIENTS',
      JSON.stringify([
        { client_id: 'typo', redirectUris: ['https://a.example/cb'] },
        { clientId: null, redirectUris: [] },
        { clientId: 42, redirectUris: [] },
        { clientId: quoted, name: 'q', redirectUris: ['https://a.example/cb'] },
      ]),
    )
    grantFor(quoted)
    expect(() =>
      registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] }),
    ).not.toThrow()
    expect(count('OauthGrant', quoted)).toBe(1)
  })
})
