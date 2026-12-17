// @vitest-environment node
// src/routes/token.test.ts
// /token is limited per caller address and client_id (R21-S1): a loop of
// refreshes by one caller is refused with 429 and Retry-After, while another
// client_id or address is untouched.

import { beforeEach, describe, expect, it } from 'vitest'
import { Route, _resetTokenRateLimitForTests } from './token'

const post = (
  Route.options.server as unknown as {
    handlers: { POST: (ctx: { request: Request }) => Promise<Response> }
  }
).handlers.POST

function tokenRequest(clientId: string, ip = '198.51.100.7'): Request {
  const request = new Request('http://localhost/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    // An unsupported grant_type answers at once, without touching the database.
    body: new URLSearchParams({ grant_type: 'nope', client_id: clientId }),
  })
  Object.defineProperty(request, 'ip', { value: ip })
  return request
}

beforeEach(() => _resetTokenRateLimitForTests())

describe('POST /token rate limit', () => {
  it('refuses the 601st request in a minute from one address and client_id, with Retry-After', async () => {
    for (let i = 0; i < 600; i++) {
      expect((await post({ request: tokenRequest('c1') })).status).toBe(400)
    }
    const over = await post({ request: tokenRequest('c1') })
    expect(over.status).toBe(429)
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(Number(over.headers.get('retry-after'))).toBeLessThanOrEqual(60)
    expect((await post({ request: tokenRequest('c2') })).status).toBe(400)
    expect(
      (await post({ request: tokenRequest('c1', '203.0.113.9') })).status,
    ).toBe(400)
  })
})
