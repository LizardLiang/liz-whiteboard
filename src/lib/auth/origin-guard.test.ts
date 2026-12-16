// @vitest-environment node
// Origin check on the cookie-setting POSTs: a foreign Origin is answered with a
// value the pages can show, and logged with the variable to set.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { refuseForeignOrigin, warnRefusedOrigin } from './origin-guard'
import { ORIGIN_REFUSED_MESSAGE } from './errors'

const prod = (extra: Record<string, string> = {}) =>
  ({ NODE_ENV: 'production', ...extra }) as NodeJS.ProcessEnv

const post = (headers: Record<string, string>) =>
  new Request('http://app.example/', { method: 'POST', headers })

/** 403 for a refusal, 200 otherwise. */
function status(request: Request, env: NodeJS.ProcessEnv): number {
  return refuseForeignOrigin(request, env) ? 403 : 200
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('refuseForeignOrigin', () => {
  it('refuses a foreign Origin', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(
      status(post({ origin: 'http://evil.test', host: 'app.example' }), prod()),
    ).toBe(403)
    expect(status(post({ origin: 'null', host: 'app.example' }), prod())).toBe(
      403,
    )
  })

  it('returns the value the sign-in and register pages show, never a thrown Response', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(
      refuseForeignOrigin(post({ origin: 'http://x.test', host: 'a' }), prod()),
    ).toEqual({
      success: false,
      error: 'ORIGIN_REFUSED',
      message: ORIGIN_REFUSED_MESSAGE,
    })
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
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const request = post({
      origin: 'https://evil.test',
      host: 'app:3000',
      'x-forwarded-host': 'evil.test',
    })
    expect(status(request, prod({ TRUST_PROXY: '1' }))).toBe(403)
    expect(status(request, prod())).toBe(403)
  })

  it('refuses a DNS-rebinding Origin when origins are configured', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const env = prod({ APP_BASE_URL: 'https://board.example.com' })
    expect(
      status(
        post({ origin: 'http://evil.test:4391', host: 'evil.test:4391' }),
        env,
      ),
    ).toBe(403)
  })

  it('allows localhost and LAN origins only outside production', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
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

describe('the refusal log', () => {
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

  it('logs an origin again after the window, and never goes silent after 100 distinct origins', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t0 = 1_000_000
    for (let i = 0; i < 150; i++) {
      warnRefusedOrigin(`http://junk-${i}.test`, 'app', t0)
    }
    expect(warn).toHaveBeenCalledTimes(150)
    warn.mockClear()
    warnRefusedOrigin('http://fresh.test', 'app', t0)
    expect(warn).toHaveBeenCalledTimes(1)
    warnRefusedOrigin('http://fresh.test', 'app', t0 + 1000)
    expect(warn).toHaveBeenCalledTimes(1)
    warnRefusedOrigin('http://fresh.test', 'app', t0 + 11 * 60_000)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('cuts a long Host to 200 characters', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    warnRefusedOrigin('http://long-host.test', 'h'.repeat(500))
    const message = String(warn.mock.calls[0][0])
    expect(message).toContain('h'.repeat(200))
    expect(message).not.toContain('h'.repeat(201))
  })
})
