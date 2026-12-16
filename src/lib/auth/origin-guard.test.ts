// @vitest-environment node
// Origin and Host check on the cookie-setting POSTs: a foreign Origin or an
// unlisted Host is answered with a value the pages can show, and logged with the
// variable to set.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { refuseForeignOrigin, warnRefusedOrigin } from './origin-guard'
import { originRefusedMessage } from './errors'

/** A production deployment that lists app.example (https). */
const prod = (extra: Record<string, string> = {}) =>
  ({
    NODE_ENV: 'production',
    APP_BASE_URL: 'https://app.example',
    ...extra,
  }) as NodeJS.ProcessEnv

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
      refuseForeignOrigin(
        post({ origin: 'http://x.test', host: 'app.example' }),
        prod(),
      ),
    ).toEqual({
      success: false,
      error: 'ORIGIN_REFUSED',
      message: originRefusedMessage('http://x.test'),
    })
  })

  it('refuses a Host the deployment does not list, with or without an Origin, naming the Host and the variables', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const headers of [
      { host: 'alias.example' },
      { host: 'alias.example', origin: 'https://alias.example' },
      { host: '192.168.1.20:3000', origin: 'http://192.168.1.20:3000' },
    ] as Array<Record<string, string>>) {
      const refused = refuseForeignOrigin(post(headers), prod())
      expect(refused?.error).toBe('ORIGIN_REFUSED')
      expect(refused?.message).toContain(headers.host)
      expect(refused?.message).toContain('APP_BASE_URL')
      expect(refused?.message).toContain('CLIENT_URL')
    }
  })

  it('allows the configured origins on a listed Host', () => {
    const env = prod({
      CLIENT_URL: 'https://a.example,https://b.example',
    })
    for (const origin of [
      'https://a.example',
      'https://b.example',
      'https://app.example',
    ]) {
      expect(status(post({ origin, host: 'app.example' }), env)).toBe(200)
    }
  })

  it('ignores X-Forwarded-Host: a client-supplied value cannot make an Origin pass', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const request = post({
      origin: 'https://evil.test',
      host: 'app.example',
      'x-forwarded-host': 'evil.test',
    })
    expect(status(request, prod({ TRUST_PROXY: '1' }))).toBe(403)
    expect(status(request, prod())).toBe(403)
  })

  it('refuses a DNS-rebinding Origin', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(
      status(
        post({ origin: 'http://evil.test:4391', host: 'evil.test:4391' }),
        prod(),
      ),
    ).toBe(403)
  })

  it('allows localhost and LAN origins only outside production', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const lan = post({
      origin: 'http://192.168.1.20:3000',
      host: 'app.example',
    })
    expect(status(lan, { NODE_ENV: 'development' } as NodeJS.ProcessEnv)).toBe(
      200,
    )
    expect(status(lan, prod())).toBe(403)
  })

  it('allows a request with no Origin on a listed Host (a non-browser API client)', () => {
    expect(status(post({ host: 'app.example' }), prod())).toBe(200)
  })

  it('outside production an unlisted Host is allowed', () => {
    expect(
      status(post({ host: 'alias.example' }), {
        NODE_ENV: 'development',
      } as NodeJS.ProcessEnv),
    ).toBe(200)
  })
})

/** A time in a window no earlier call used: the log keeps its budget between calls. */
let clock = Date.now()
function futureWindow(): number {
  clock += 100 * 10 * 60_000
  return clock
}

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

  it('writes at most 20 lines per window however many distinct origins arrive, then one summary line', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t0 = futureWindow()
    for (let i = 0; i < 500; i++) {
      warnRefusedOrigin(`http://junk-${i}.test`, 'app', t0 + i)
    }
    expect(warn).toHaveBeenCalledTimes(20)
    warn.mockClear()
    // The next window: one summary of what was dropped, then logging resumes.
    const t1 = t0 + 11 * 60_000
    warnRefusedOrigin('http://fresh.test', 'app', t1)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(String(warn.mock.calls[0][0])).toContain('480 more refused origins')
    expect(String(warn.mock.calls[1][0])).toContain('http://fresh.test')
    warnRefusedOrigin('http://fresh.test', 'app', t1 + 1000)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('logs an origin again after the window', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t0 = futureWindow()
    warnRefusedOrigin('http://again.test', 'app', t0)
    warnRefusedOrigin('http://again.test', 'app', t0 + 1000)
    expect(warn).toHaveBeenCalledTimes(1)
    warnRefusedOrigin('http://again.test', 'app', t0 + 11 * 60_000)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('cuts a long Host to 200 characters', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    warnRefusedOrigin('http://long-host.test', 'h'.repeat(500), futureWindow())
    const message = String(warn.mock.calls[0][0])
    expect(message).toContain('h'.repeat(200))
    expect(message).not.toContain('h'.repeat(201))
  })
})
