// @vitest-environment node
// The socket handshake reads the session cookie name its own scheme allows: a
// plain `session_token` is no credential on a handshake that proves https.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { authenticateSocketHandshake } from './socket-handshake'
import { validateSessionToken } from '@/lib/auth/session'
import { UNAUTHORIZED_HANDSHAKE } from '@/lib/socket-protocol'

vi.mock('@/lib/auth/session', () => ({ validateSessionToken: vi.fn() }))
vi.mock('@/lib/oauth/collab-verify', () => ({ validateCollabToken: vi.fn() }))

const session = {
  user: { id: 'u1', username: 'u', email: 'u@example.com' },
  session: { id: 's1', expiresAt: new Date(Date.now() + 60_000) },
}

async function handshake(headers: {
  cookie?: string
  host?: string
  origin?: string
  'sec-fetch-site'?: string
}): Promise<Error | undefined> {
  const socket = { handshake: { auth: {}, headers }, data: {} }
  let result: Error | undefined
  await authenticateSocketHandshake(socket, (err) => {
    result = err
  })
  return result
}

afterEach(() => {
  vi.unstubAllEnvs()
})

beforeEach(() => {
  vi.mocked(validateSessionToken).mockReset()
  vi.mocked(validateSessionToken).mockResolvedValue(session)
})

describe('authenticateSocketHandshake cookie names', () => {
  it('refuses a plain session_token on an https Origin without looking it up', async () => {
    const err = await handshake({
      cookie: 'session_token=planted',
      origin: 'https://board.example.com',
    })
    expect(err?.message).toBe(UNAUTHORIZED_HANDSHAKE)
    expect(validateSessionToken).not.toHaveBeenCalled()
  })

  it('accepts the __Host- cookie on an https Origin', async () => {
    const err = await handshake({
      cookie: 'session_token=planted; __Host-session_token=real',
      origin: 'https://board.example.com',
      host: 'board.example.com',
    })
    expect(err).toBeUndefined()
    expect(validateSessionToken).toHaveBeenCalledWith('real')
  })

  it('accepts the plain cookie on an http LAN Origin', async () => {
    const err = await handshake({
      cookie: 'session_token=lan',
      origin: 'http://192.168.1.20:3000',
      host: '192.168.1.20:3000',
    })
    expect(err).toBeUndefined()
    expect(validateSessionToken).toHaveBeenCalledWith('lan')
  })

  it('a configured https host refuses a plain cookie on a polling handshake with no Origin', async () => {
    vi.stubEnv('CLIENT_URL', 'https://board.example.com')
    const err = await handshake({
      cookie: 'session_token=planted',
      host: 'board.example.com',
    })
    expect(err?.message).toBe(UNAUTHORIZED_HANDSHAKE)
    expect(validateSessionToken).not.toHaveBeenCalled()
  })

  it('the same host accepts the __Host- cookie with no Origin', async () => {
    vi.stubEnv('CLIENT_URL', 'https://board.example.com')
    const err = await handshake({
      cookie: 'session_token=planted; __Host-session_token=real',
      host: 'board.example.com',
      'sec-fetch-site': 'same-origin',
    })
    expect(err).toBeUndefined()
    expect(validateSessionToken).toHaveBeenCalledWith('real')
  })

  it('in production a host the deployment does not list authenticates no cookie, on a polling handshake or with an Origin', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('CLIENT_URL', 'https://board.example.com')
    for (const headers of [
      { cookie: '__Host-session_token=real', host: 'alias.example.com' },
      { cookie: 'session_token=lan', host: '192.168.1.20:3000' },
      {
        cookie: '__Host-session_token=real',
        host: 'alias.example.com',
        origin: 'https://alias.example.com',
      },
    ]) {
      const err = await handshake(headers)
      expect(err?.message).toBe(UNAUTHORIZED_HANDSHAKE)
    }
    expect(validateSessionToken).not.toHaveBeenCalled()
  })
})
