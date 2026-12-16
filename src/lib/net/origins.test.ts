// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  configuredOrigins,
  isAllowedOriginName,
  isOriginAllowed,
  originScheme,
} from './origins'

const prod = (extra: Record<string, string> = {}) =>
  ({ NODE_ENV: 'production', ...extra }) as NodeJS.ProcessEnv

describe('originScheme', () => {
  it('reads http and https, and treats null or garbage as unknown', () => {
    expect(originScheme('https://a.example')).toBe('https')
    expect(originScheme('http://192.168.1.2:3000')).toBe('http')
    expect(originScheme('null')).toBeNull()
    expect(originScheme('')).toBeNull()
    expect(originScheme(undefined)).toBeNull()
    expect(originScheme('ftp://a.example')).toBeNull()
  })
})

describe('isOriginAllowed (production)', () => {
  it('refuses a foreign origin even with credentials-capable requests', () => {
    expect(isOriginAllowed('https://evil.example', 'app.example', prod())).toBe(
      false,
    )
  })

  it('accepts the configured CLIENT_URL list (comma separated)', () => {
    const env = prod({
      CLIENT_URL: 'https://a.example, https://b.example:8443/',
    })
    expect(isOriginAllowed('https://a.example', 'x', env)).toBe(true)
    expect(isOriginAllowed('https://b.example:8443', 'x', env)).toBe(true)
    expect(isOriginAllowed('https://c.example', 'x', env)).toBe(false)
  })

  it('accepts the origin that matches the request Host when nothing is configured', () => {
    expect(isOriginAllowed('https://app.example', 'app.example', prod())).toBe(
      true,
    )
  })

  it('does not trust localhost or LAN origins in production', () => {
    expect(
      isOriginAllowed('http://localhost:3000', 'app.example', prod()),
    ).toBe(false)
    expect(
      isOriginAllowed('http://192.168.1.20:3000', 'app.example', prod()),
    ).toBe(false)
  })

  it('allows a request with no Origin and refuses a malformed one', () => {
    expect(isOriginAllowed(undefined, 'app.example', prod())).toBe(true)
    expect(isOriginAllowed('not a url', 'app.example', prod())).toBe(false)
  })
})

describe('isOriginAllowed: Host must be a configured host (DNS rebinding)', () => {
  const configured = prod({ APP_BASE_URL: 'https://board.example.com' })

  it('refuses a rebinding page whose Origin and Host are both the attacker name', () => {
    expect(
      isOriginAllowed('http://evil.test:4391', 'evil.test:4391', configured),
    ).toBe(false)
    expect(isOriginAllowed('https://evil.test', 'evil.test', configured)).toBe(
      false,
    )
  })

  it('still accepts the configured origin and a same-host request on a configured host', () => {
    expect(
      isOriginAllowed('https://board.example.com', 'anything', configured),
    ).toBe(true)
    expect(
      isOriginAllowed(
        'http://board.example.com',
        'board.example.com',
        configured,
      ),
    ).toBe(true)
  })

  it('matches the Host case-insensitively and with its port', () => {
    const withPort = prod({ CLIENT_URL: 'https://board.example.com:8443' })
    expect(
      isOriginAllowed(
        'http://BOARD.example.com:8443',
        'Board.Example.com:8443',
        withPort,
      ),
    ).toBe(true)
    expect(
      isOriginAllowed(
        'http://board.example.com:9',
        'board.example.com:9',
        withPort,
      ),
    ).toBe(false)
  })

  it('keeps the Host match outside production, or with nothing configured', () => {
    const dev = {
      NODE_ENV: 'development',
      APP_BASE_URL: 'https://board.example.com',
    } as NodeJS.ProcessEnv
    expect(isOriginAllowed('http://evil.test', 'evil.test', dev)).toBe(true)
    expect(isOriginAllowed('http://evil.test', 'evil.test', prod())).toBe(true)
  })
})

describe('isOriginAllowed (development)', () => {
  const dev = { NODE_ENV: 'development' } as NodeJS.ProcessEnv

  it('allows localhost and LAN origins on any port', () => {
    expect(isOriginAllowed('http://localhost:3000', 'x', dev)).toBe(true)
    expect(isOriginAllowed('http://127.0.0.1:5173', 'x', dev)).toBe(true)
    expect(isOriginAllowed('http://192.168.1.20:3000', 'x', dev)).toBe(true)
    expect(isOriginAllowed('http://10.0.0.5:3000', 'x', dev)).toBe(true)
  })

  it('still refuses a public foreign origin', () => {
    expect(isOriginAllowed('https://evil.example', 'x', dev)).toBe(false)
  })
})

describe('isAllowedOriginName', () => {
  it('is the configured-or-dev rule without the Host match', () => {
    const env = prod({ CLIENT_URL: 'https://a.example' })
    expect(isAllowedOriginName('https://a.example', env)).toBe(true)
    expect(isAllowedOriginName('https://b.example', env)).toBe(false)
    expect(isAllowedOriginName('http://192.168.1.2:3000', env)).toBe(false)
    expect(
      isAllowedOriginName('http://192.168.1.2:3000', {
        NODE_ENV: 'development',
      } as NodeJS.ProcessEnv),
    ).toBe(true)
  })
})

describe('configuredOrigins', () => {
  it('includes APP_BASE_URL and ignores junk entries', () => {
    const origins = configuredOrigins({
      CLIENT_URL: 'nonsense,https://a.example',
      APP_BASE_URL: 'https://pub.example/app',
    } as NodeJS.ProcessEnv)
    expect([...origins].sort()).toEqual([
      'https://a.example',
      'https://pub.example',
    ])
  })
})
