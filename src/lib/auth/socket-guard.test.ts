// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { boardNamespaceRegex } from './socket-guard'
import { configuredOrigins, isOriginAllowed } from '@/lib/net/origins'

const prod = (extra: Record<string, string> = {}) =>
  ({ NODE_ENV: 'production', ...extra }) as NodeJS.ProcessEnv

describe('boardNamespaceRegex', () => {
  const id = '3f2b8c1e-7a4d-4e9b-9c55-0a1b2c3d4e5f'

  it('matches only a uuid after the prefix', () => {
    expect(boardNamespaceRegex('issues').test(`/issues/${id}`)).toBe(true)
    expect(boardNamespaceRegex('issues').test('/issues/abc')).toBe(false)
    expect(boardNamespaceRegex('issues').test(`/issues/${id}/x`)).toBe(false)
    expect(boardNamespaceRegex('issues').test(`/canvas/${id}`)).toBe(false)
    expect(boardNamespaceRegex('whiteboard').test(`/whiteboard/${id}`)).toBe(
      true,
    )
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

  it('accepts the origin that matches the request Host (no CLIENT_URL)', () => {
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
