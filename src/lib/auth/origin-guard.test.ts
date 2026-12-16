// @vitest-environment node
// Origin check on the cookie-setting POSTs: foreign Origins get 403 and one\n// logged warning naming what to configure.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { assertAllowedOrigin } from './origin-guard'
import { ORIGIN_REFUSED_BODY } from './errors'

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

  it("allows the configured origins and the request's own Host", () => {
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

  it('ignores X-Forwarded-Host: a client-supplied value cannot make an Origin pass', () => {
    const request = post({
      origin: 'https://evil.test',
      host: 'app:3000',
      'x-forwarded-host': 'evil.test',
    })
    expect(status(request, prod({ TRUST_PROXY: '1' }))).toBe(403)
    expect(status(request, prod())).toBe(403)
  })

  it('refuses a DNS-rebinding Origin when origins are configured', () => {
    const env = prod({ APP_BASE_URL: 'https://board.example.com' })
    expect(
      status(
        post({ origin: 'http://evil.test:4391', host: 'evil.test:4391' }),
        env,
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

  describe('the refusal log', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('warns once per refused origin, naming Origin, Host and the variable to set', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const request = post({
        origin: 'http://log-me.test:4394',
        host: 'app.example',
      })
      status(request, prod())
      status(request, prod())
      status(post({ origin: 'http://other.test', host: 'app.example' }), prod())
      expect(warn).toHaveBeenCalledTimes(2)
      const message = String(warn.mock.calls[0][0])
      expect(message).toContain('http://log-me.test:4394')
      expect(message).toContain('app.example')
      expect(message).toContain('PUBLIC_ORIGIN')
      expect(message).toContain('CLIENT_URL')
      expect(message).toContain('APP_BASE_URL')
    })

    it('answers with the body the sign-in page recognises', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        assertAllowedOrigin(
          post({ origin: 'http://x.test', host: 'a' }),
          prod(),
        )
      } catch (thrown) {
        expect(await (thrown as Response).text()).toBe(ORIGIN_REFUSED_BODY)
        return
      }
      throw new Error('expected a refusal')
    })
  })
})
