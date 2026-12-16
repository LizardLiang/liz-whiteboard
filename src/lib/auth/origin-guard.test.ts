// @vitest-environment node
// Origin check on the cookie-setting POSTs (R8 S5).

import { describe, expect, it } from 'vitest'
import { assertAllowedOrigin } from './origin-guard'

const prod = (extra: Record<string, string> = {}) =>
  ({ NODE_ENV: 'production', ...extra }) as NodeJS.ProcessEnv

const post = (headers: Record<string, string>) =>
  new Request('http://app.example/', { method: 'POST', headers })

function status(request: Request, env: NodeJS.ProcessEnv): number {
  try {
    assertAllowedOrigin(request, env)
    return 200
  } catch (thrown) {
    if (thrown instanceof Response) return thrown.status
    throw thrown
  }
}

describe('assertAllowedOrigin', () => {
  it('refuses a foreign Origin with 403', () => {
    expect(
      status(post({ origin: 'http://evil.test', host: 'app.example' }), prod()),
    ).toBe(403)
    expect(status(post({ origin: 'null', host: 'app.example' }), prod())).toBe(
      403,
    )
  })

  it('allows the configured origins and the request own Host', () => {
    const env = prod({
      CLIENT_URL: 'https://a.example,https://b.example',
      APP_BASE_URL: 'https://board.example.com',
    })
    for (const origin of [
      'https://a.example',
      'https://b.example',
      'https://board.example.com',
    ]) {
      expect(status(post({ origin, host: 'x' }), env)).toBe(200)
    }
    expect(
      status(
        post({ origin: 'http://app.example', host: 'app.example' }),
        prod(),
      ),
    ).toBe(200)
  })

  it('allows a trusted X-Forwarded-Host when the proxy rewrote Host', () => {
    const request = post({
      origin: 'https://board.example.com',
      host: 'app:3000',
      'x-forwarded-host': 'evil.test, board.example.com',
    })
    expect(status(request, prod({ TRUST_PROXY: '1' }))).toBe(200)
    expect(status(request, prod())).toBe(403)
    expect(
      status(
        post({
          origin: 'https://evil.test',
          host: 'app:3000',
          'x-forwarded-host': 'evil.test, board.example.com',
        }),
        prod({ TRUST_PROXY: '1' }),
      ),
    ).toBe(403)
  })

  it('allows localhost and LAN origins only outside production', () => {
    const lan = post({ origin: 'http://192.168.1.20:3000', host: 'app' })
    expect(status(lan, { NODE_ENV: 'development' } as NodeJS.ProcessEnv)).toBe(
      200,
    )
    expect(status(lan, prod())).toBe(403)
  })

  it('allows a request with no Origin (a non-browser API client)', () => {
    expect(status(post({ host: 'app.example' }), prod())).toBe(200)
  })
})
