// M8: Origin policy for Socket.IO handshakes.

import { describe, expect, it, vi } from 'vitest'

import { authenticateSocketHandshake } from './socket-handshake'
import { isCookieHandshakeOriginOk, isOriginAllowed } from '@/lib/net/origins'

const prod = { NODE_ENV: 'production', APP_BASE_URL: 'https://app.example.com' } as NodeJS.ProcessEnv
const dev = { NODE_ENV: 'development' } as NodeJS.ProcessEnv

const allowed = (
  req: { headers: { origin?: string; host?: string; cookie?: string } },
  env: NodeJS.ProcessEnv,
) => isOriginAllowed(req.headers.origin, req.headers.host, env)

describe('isOriginAllowed (allowRequest)', () => {
  it('rejects a foreign Origin (cookie or not)', () => {
    expect(allowed({ headers: { origin: 'https://evil.example', cookie: 'session_token=x' } }, prod)).toBe(false)
  })
  it('accepts the configured Origin', () => {
    expect(allowed({ headers: { origin: 'https://app.example.com' } }, prod)).toBe(true)
  })
  it('accepts a bearer handshake with no Origin (MCP / Node client)', () => {
    expect(allowed({ headers: {} }, prod)).toBe(true)
  })
  it('accepts CLIENT_URL list entries', () => {
    const env = { ...prod, CLIENT_URL: 'https://a.test, https://b.test' } as NodeJS.ProcessEnv
    expect(allowed({ headers: { origin: 'https://b.test' } }, env)).toBe(true)
  })
  it('prod without config does not let a matching Host vouch for an Origin', () => {
    const env = { NODE_ENV: 'production' } as NodeJS.ProcessEnv
    expect(
      allowed({ headers: { origin: 'https://x.test', host: 'x.test' } }, env),
    ).toBe(false)
  })
  it('dev allows LAN/loopback on any port but not public hosts', () => {
    expect(allowed({ headers: { origin: 'http://192.168.1.20:3001' } }, dev)).toBe(true)
    expect(allowed({ headers: { origin: 'http://localhost:3000' } }, dev)).toBe(true)
    expect(allowed({ headers: { origin: 'https://evil.example' } }, dev)).toBe(false)
  })
  it('prod does not allow LAN origins implicitly', () => {
    expect(allowed({ headers: { origin: 'http://192.168.1.20:3001' } }, prod)).toBe(false)
  })
  it('rejects a malformed or null Origin', () => {
    expect(allowed({ headers: { origin: 'null' } }, prod)).toBe(false)
    expect(allowed({ headers: { origin: 'not a url' } }, prod)).toBe(false)
  })
})

describe('isCookieHandshakeOriginOk', () => {
  it('requires an allowed Origin when present', () => {
    expect(isCookieHandshakeOriginOk({ origin: 'https://evil.example' }, prod)).toBe(false)
    expect(isCookieHandshakeOriginOk({ origin: 'https://app.example.com' }, prod)).toBe(true)
  })
  it('without Origin requires Sec-Fetch-Site same-origin', () => {
    expect(isCookieHandshakeOriginOk({}, prod)).toBe(false)
    expect(isCookieHandshakeOriginOk({ 'sec-fetch-site': 'cross-site' }, prod)).toBe(false)
    expect(isCookieHandshakeOriginOk({ 'sec-fetch-site': 'same-origin' }, prod)).toBe(true)
  })
})

describe('authenticateSocketHandshake: cookie path origin gate', () => {
  it('refuses a cookie handshake without Origin proof before touching the session', async () => {
    const next = vi.fn()
    await authenticateSocketHandshake(
      { handshake: { auth: {}, headers: { cookie: 'session_token=abc' } }, data: {} },
      next,
    )
    expect(next).toHaveBeenCalledTimes(1)
    expect((next.mock.calls[0][0] as Error).message).toBe('UNAUTHORIZED')
  })
})
