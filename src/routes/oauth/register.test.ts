// @vitest-environment node
// src/routes/oauth/register.test.ts
// Unit tests for the /oauth/register DCR endpoint's rate limiter and its
// underlying registration path (AC4). Mirrors the collab-token.test.ts
// pattern of testing exported handler-support functions directly.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_REGISTRATIONS_PER_HOUR,
  Route,
  _resetIpRateLimitForTests,
  checkIpRateLimit,
  checkRegistrationCap,
  isDcrEnabled,
} from './register'
import {
  _resetClientStoreForTests,
  getClient,
  registerClient,
} from '@/lib/oauth/clients'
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

describe('the global registration cap', () => {
  it('allows MAX_REGISTRATIONS_PER_HOUR registrations, then none until reset', () => {
    for (let i = 0; i < MAX_REGISTRATIONS_PER_HOUR; i++) {
      expect(checkRegistrationCap()).toBe(true)
    }
    expect(checkRegistrationCap()).toBe(false)
    _resetIpRateLimitForTests()
    expect(checkRegistrationCap()).toBe(true)
  })

  it('answers 429 to a registration from a fresh address once the hour is full', async () => {
    const post = (
      Route.options.server as unknown as {
        handlers: {
          POST: (ctx: { request: Request }) => Promise<Response>
        }
      }
    ).handlers.POST
    const register = (ip: string) => {
      const request = new Request('http://localhost/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:9/cb'] }),
      })
      Object.defineProperty(request, 'ip', { value: ip })
      return post({ request })
    }
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    for (let i = 0; i < MAX_REGISTRATIONS_PER_HOUR; i++) {
      expect((await register('198.51.100.' + (i % 250))).status).not.toBe(429)
    }
    const over = await register('203.0.113.77')
    expect(over.status).toBe(429)
    expect(over.headers.get('retry-after')).toBe('3600')
    log.mockRestore()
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
