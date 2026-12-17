// @vitest-environment node
// src/routes/oauth/register.test.ts
// Unit tests for the /oauth/register DCR endpoint's rate limiter and its
// underlying registration path (AC4). Mirrors the collab-token.test.ts
// pattern of testing exported handler-support functions directly.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_REGISTRATIONS_PER_NETWORK_PER_HOUR,
  Route,
  _resetIpRateLimitForTests,
  checkIpRateLimit,
  isDcrEnabled,
} from './register'
import {
  MAX_UNUSED_CLIENTS,
  _resetClientStoreForTests,
  getClient,
  markAuthorized,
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
    for (let i = 0; i < MAX_REGISTRATIONS_PER_NETWORK_PER_HOUR; i++) {
      const res = await register(`2001:db8:abcd:${(i + 1).toString(16)}::1`)
      expect(res.status).toBe(201)
    }
    const over = await register('2001:db8:abcd:ffff::1')
    expect(over.status).toBe(429)
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(Number(over.headers.get('retry-after'))).toBeLessThanOrEqual(3600)
    expect(over.headers.get('content-type')).toBe('application/json')
    expect((await register('2001:db8:abce::1')).status).toBe(201)
  })

  it('one IPv4 /24 shares a bucket, and another /24 does not', async () => {
    for (let i = 0; i < MAX_REGISTRATIONS_PER_NETWORK_PER_HOUR; i++) {
      expect((await register(`198.51.100.${i + 1}`)).status).toBe(201)
    }
    expect((await register('198.51.100.200')).status).toBe(429)
    expect((await register('198.51.101.1')).status).toBe(201)
  })

  it('a flood from many networks never makes a fresh registration fail, and stored unused rows stay at the cap', async () => {
    for (let i = 0; i < MAX_UNUSED_CLIENTS + 40; i++) {
      registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    }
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
    expect(getClient(first.clientId)).not.toBeNull()
    const last = registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    expect(getClient(first.clientId)).toBeNull()
    expect(getClient(last.clientId)).not.toBeNull()
  })

  it('never evicts a client that was authorized, holds a consent, or holds a token', () => {
    const authorized = registerClient({
      redirectUris: ['http://127.0.0.1:9/cb'],
    })
    markAuthorized(authorized.clientId)
    const consented = registerClient({
      redirectUris: ['http://127.0.0.1:9/cb'],
    })
    db.prepare(
      `INSERT INTO "OauthGrant" (userId, clientId, scope) VALUES ('u1', ?, 'whiteboard')`,
    ).run(consented.clientId)
    const withToken = registerClient({
      redirectUris: ['http://127.0.0.1:9/cb'],
    })
    db.prepare(
      `INSERT INTO "OauthRefreshToken" (tokenHash, familyId, userId, clientId, scope, resource, expiresAt)
       VALUES ('h1', 'f1', 'u1', ?, 'whiteboard', 'r', 9999999999999)`,
    ).run(withToken.clientId)
    for (let i = 0; i < MAX_UNUSED_CLIENTS * 2; i++) {
      registerClient({ redirectUris: ['http://127.0.0.1:9/cb'] })
    }
    for (const kept of [authorized, consented, withToken]) {
      expect(getClient(kept.clientId)).not.toBeNull()
    }
    db.prepare(`DELETE FROM "OauthGrant" WHERE userId = 'u1'`).run()
    db.prepare(`DELETE FROM "OauthRefreshToken" WHERE tokenHash = 'h1'`).run()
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
