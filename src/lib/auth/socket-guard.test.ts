// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { allowSocketRequest, boardNamespaceRegex } from './socket-guard'
import type { IncomingMessage } from 'node:http'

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

describe('allowSocketRequest agrees with the login Origin check', () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
  })

  function allowed(origin: string, host: string): boolean {
    let result = false
    allowSocketRequest(
      { headers: { origin, host } } as unknown as IncomingMessage,
      (_err, success) => {
        result = success
      },
    )
    return result
  }

  it('refuses a DNS-rebinding page in production with configured origins', () => {
    process.env.NODE_ENV = 'production'
    process.env.APP_BASE_URL = 'https://board.example.com'
    delete process.env.CLIENT_URL
    expect(allowed('http://evil.test:4391', 'evil.test:4391')).toBe(false)
    expect(allowed('https://board.example.com', 'app:3000')).toBe(true)
  })

  it('logs a refused handshake once, naming the Origin and Host (P10-1)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    process.env.NODE_ENV = 'production'
    process.env.APP_BASE_URL = 'https://board.example.com'
    delete process.env.CLIENT_URL
    expect(allowed('http://socket-evil.test:4392', 'app:3000')).toBe(false)
    expect(allowed('http://socket-evil.test:4392', 'app:3000')).toBe(false)
    expect(allowed('https://board.example.com', 'app:3000')).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain(
      'http://socket-evil.test:4392',
    )
    warn.mockRestore()
  })
})
