// src/lib/auth/socket-handshake.test.ts
// Tests for the shared socket session-expiry primitive (Hermes review, W6).
//
// `isSocketSessionExpired` is a cross-namespace auth primitive: both
// `/whiteboard/:id` and `/canvas/:boardId` gate every mutation on it. Its
// whole job is to fail CLOSED, and the original implementation
// (`Date.now() > socket.data.sessionExpiresAt`) failed OPEN on a missing
// expiry, because `Date.now() > undefined` is `false`.
//
// `authenticateSocketHandshake` is tested below against the real function,
// with the session lookup and the token check mocked.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  authenticateSocketHandshake,
  isSocketSessionExpired,
} from './socket-handshake'
import { validateSessionToken } from '@/lib/auth/session'
import { validateCollabToken } from '@/lib/oauth/collab-verify'

vi.mock('@/lib/auth/session', () => ({ validateSessionToken: vi.fn() }))
vi.mock('@/lib/oauth/collab-verify', () => ({ validateCollabToken: vi.fn() }))
vi.mock('@/lib/auth/cookies', () => ({
  parseSessionCookie: (cookie: string) => (cookie ? 'tok' : null),
  requestSchemeOf: () => null,
}))

describe('isSocketSessionExpired', () => {
  it('is false for an expiry in the future', () => {
    expect(
      isSocketSessionExpired({
        data: { sessionExpiresAt: Date.now() + 60_000 },
      }),
    ).toBe(false)
  })

  it('is true for an expiry in the past', () => {
    expect(
      isSocketSessionExpired({ data: { sessionExpiresAt: Date.now() - 1 } }),
    ).toBe(true)
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a numeric string', '9999999999999'],
    ['NaN', Number.NaN],
    ['an object', {}],
  ])('fails CLOSED when the expiry is %s', (_label, value) => {
    // Every one of these makes `Date.now() > value` false, so the previous
    // implementation treated a socket with no usable expiry as having a
    // VALID session. Unreachable through today's middleware, which always
    // sets a number — but a future namespace that forgets to run the
    // middleware must be denied, not admitted.
    expect(isSocketSessionExpired({ data: { sessionExpiresAt: value } })).toBe(
      true,
    )
  })

  it('fails CLOSED when the socket carries no data at all', () => {
    expect(isSocketSessionExpired({ data: {} })).toBe(true)
  })
})

describe('authenticateSocketHandshake: what the client is told', () => {
  beforeEach(() => {
    vi.mocked(validateSessionToken).mockReset()
    vi.mocked(validateCollabToken).mockReset()
  })

  function handshake(cookie = 'session_token=tok', token?: string) {
    return {
      handshake: { auth: token ? { token } : {}, headers: { cookie, 'sec-fetch-site': 'same-origin' } },
      data: {} as Record<string, unknown>,
    }
  }

  it('admits a live session and records it', async () => {
    vi.mocked(validateSessionToken).mockResolvedValue({
      user: { id: 'u1' },
      session: { id: 's1', expiresAt: new Date(1_000) },
    } as never)
    const socket = handshake()
    const next = vi.fn()
    await authenticateSocketHandshake(socket, next)
    expect(next).toHaveBeenCalledWith()
    expect(socket.data).toMatchObject({ userId: 'u1', sessionId: 's1' })
  })

  it('says UNAUTHORIZED for a session that is gone', async () => {
    vi.mocked(validateSessionToken).mockResolvedValue(null)
    const next = vi.fn()
    await authenticateSocketHandshake(handshake(), next)
    expect(next.mock.calls[0][0]).toMatchObject({ message: 'UNAUTHORIZED' })
  })

  it('says UNAUTHORIZED when there is no cookie', async () => {
    const next = vi.fn()
    await authenticateSocketHandshake(handshake(''), next)
    expect(next.mock.calls[0][0]).toMatchObject({ message: 'UNAUTHORIZED' })
  })

  it('says SERVER_ERROR, not UNAUTHORIZED, when the session lookup throws', async () => {
    vi.mocked(validateSessionToken).mockRejectedValue(new Error('db locked'))
    const next = vi.fn()
    await authenticateSocketHandshake(handshake(), next)
    expect(next.mock.calls[0][0]).toMatchObject({ message: 'SERVER_ERROR' })
  })

  it('still says UNAUTHORIZED for an invalid collab token', async () => {
    vi.mocked(validateCollabToken).mockRejectedValue(new Error('bad jwt'))
    const next = vi.fn()
    await authenticateSocketHandshake(handshake('', 'jwt'), next)
    expect(next.mock.calls[0][0]).toMatchObject({ message: 'UNAUTHORIZED' })
  })
})
