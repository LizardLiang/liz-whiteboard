// @vitest-environment node
// Origin and Host check on the cookie-setting POSTs: a foreign Origin or an
// unlisted Host is answered with a value the pages can show, and logged with the
// variable to set.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  refuseForeignOrigin,
  resetRefusalLog,
  warnLoginRateLimited,
  warnRefusedOrigin,
  warnRefusedSocketToken,
  warnUnreadableServerFn,
} from './origin-guard'
import { originRefusedMessage } from './errors'
import { TokenCheckUnavailableError } from '@/lib/oauth/token-version'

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
    expect(status(request, prod({ TRUSTED_PROXY_IPS: '203.0.113.5' }))).toBe(
      403,
    )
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
    expect(status(lan, { NODE_ENV: 'development' })).toBe(200)
    expect(status(lan, prod())).toBe(403)
  })

  it('allows a request with no Origin on a listed Host (a non-browser API client)', () => {
    expect(status(post({ host: 'app.example' }), prod())).toBe(200)
  })

  it('outside production an unlisted Host is allowed', () => {
    expect(
      status(post({ host: 'alias.example' }), {
        NODE_ENV: 'development',
      }),
    ).toBe(200)
  })
})

describe('the refusal log', () => {
  beforeEach(() => {
    resetRefusalLog()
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

  it('writes at most 20 lines per window however many distinct origins arrive, then one summary line', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t0 = Date.now()
    for (let i = 0; i < 500; i++) {
      warnRefusedOrigin(`http://junk-${i}.test`, 'app', t0 + i)
    }
    expect(warn).toHaveBeenCalledTimes(20)
    warn.mockClear()
    // The next window: one summary of what was dropped, then logging resumes.
    const t1 = t0 + 11 * 60_000
    warnRefusedOrigin('http://fresh.test', 'app', t1)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(String(warn.mock.calls[0][0])).toContain('480 more log lines')
    expect(String(warn.mock.calls[1][0])).toContain('http://fresh.test')
    warnRefusedOrigin('http://fresh.test', 'app', t1 + 1000)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('logs an origin again after the window', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t0 = Date.now()
    warnRefusedOrigin('http://again.test', 'app', t0)
    warnRefusedOrigin('http://again.test', 'app', t0 + 1000)
    expect(warn).toHaveBeenCalledTimes(1)
    warnRefusedOrigin('http://again.test', 'app', t0 + 11 * 60_000)
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('cuts a long Host to 200 characters', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    warnRefusedOrigin('http://long-host.test', 'h'.repeat(500), Date.now())
    const message = String(warn.mock.calls[0][0])
    expect(message).toContain('h'.repeat(200))
    expect(message).not.toContain('h'.repeat(201))
  })
})

describe('the refusal log across module copies and clock steps', () => {
  beforeEach(() => {
    resetRefusalLog()
  })

  it('shares one budget between two copies of the module (the bundle and the source import)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.resetModules()
    const second = await import('./origin-guard')
    expect(second.warnRefusedOrigin).not.toBe(warnRefusedOrigin)
    const t0 = Date.now()
    for (let i = 0; i < 60; i++) {
      const guard = i % 2 === 0 ? warnRefusedOrigin : second.warnRefusedOrigin
      guard(`http://copy-${i}.test`, 'app', t0 + i)
    }
    expect(warn).toHaveBeenCalledTimes(20)
  })

  it('rolls the window when the clock steps backwards', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t0 = Date.now()
    for (let i = 0; i < 30; i++)
      warnRefusedOrigin(`http://a-${i}.test`, 'app', t0)
    expect(warn).toHaveBeenCalledTimes(20)
    warn.mockClear()
    warnRefusedOrigin('http://after-step.test', 'app', t0 - 60 * 60_000)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(String(warn.mock.calls[0][0])).toContain('10 more log lines')
    expect(String(warn.mock.calls[1][0])).toContain('http://after-step.test')
  })

  it('names the keys refused more than once in the summary, at most five', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t0 = Date.now()
    for (let i = 0; i < 20; i++)
      warnRefusedOrigin(`http://fill-${i}.test`, 'app', t0)
    for (let n = 0; n < 3; n++) {
      for (let k = 0; k < 7; k++)
        warnRefusedOrigin(`http://repeat-${k}.test`, 'app', t0)
    }
    warnRefusedOrigin('http://once.test', 'app', t0)
    warn.mockClear()
    warnRefusedOrigin('http://next.test', 'app', t0 + 11 * 60_000)
    const summary = String(warn.mock.calls[0][0])
    expect(summary).toContain('http://repeat-0.test x3')
    expect(summary).not.toContain('once.test')
    expect(summary.match(/repeat-\d/g)).toHaveLength(5)
  })
})

// R6-2: lines anyone can cause without signing in are few and short.
describe('lines an anonymous caller can cause', () => {
  beforeEach(() => {
    resetRefusalLog()
  })

  it('writes one line per address for refused logins, however many there are', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const t0 = Date.now()
    for (let i = 0; i < 500; i++) warnLoginRateLimited('203.0.113.7', t0 + i)
    expect(warn.mock.calls).toEqual([
      ['[auth] Login refused: IP rate limit reached (ip=203.0.113.7)'],
    ])
  })

  // R7-1: lines anyone can cause do not use up those of another kind.
  it('still logs a refused login after a flood of junk origins', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 50; i++)
      warnRefusedOrigin(`http://junk-${i}.test`, 'app')
    warn.mockClear()
    warnLoginRateLimited('203.0.113.7')
    warnRefusedSocketToken(new Error('bad token'))
    warnUnreadableServerFn(new Error('unreadable'))
    expect(warn).toHaveBeenCalledTimes(3)
    expect(String(warn.mock.calls[0][0])).toContain('ip=203.0.113.7')
  })

  it('names why a token could not be checked', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    warnRefusedSocketToken(
      new TokenCheckUnavailableError(new Error('disk I/O error')),
    )
    expect(String(warn.mock.calls[0][0])).toContain('disk I/O error')
  })

  it('writes one short line per kind of refused socket token', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = Object.assign(new Error('x'.repeat(50_000)), {
      code: 'ERR_JWS_INVALID',
    })
    for (let i = 0; i < 500; i++) warnRefusedSocketToken(error)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0]).length).toBeLessThan(300)
  })

  it('writes one short line for unreadable server-function calls', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 500; i++) {
      warnUnreadableServerFn(
        new Error(`not found for ${'a'.repeat(12_000)}${i}`),
      )
    }
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0]).length).toBeLessThan(300)
  })
})
