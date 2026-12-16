// @vitest-environment node
// Logout cuts the sockets opened with the session it ends.
import { beforeEach, describe, expect, it } from 'vitest'
import { createAuthSession } from '@/data/session'
import { db } from '@/db'
import { endSessionByToken } from '@/lib/auth/logout'
import { hashToken } from '@/lib/auth/session'
import { trackSocket } from '@/lib/auth/socket-guard'
import { makeUser, resetDb } from '@/test/db-helpers'

function fakeSocket(sessionId: string) {
  const emitted: Array<string> = []
  const socket = {
    connected: true,
    data: { userId: 'u', sessionId, sessionExpiresAt: Date.now() + 1e6 },
    emitted,
    disconnected: false,
    disconnect() {
      socket.disconnected = true
    },
    emit(event: string) {
      emitted.push(event)
    },
    on() {},
  }
  return socket
}

beforeEach(() => {
  resetDb()
  globalThis.__lizGuardedSockets?.clear()
})

describe('endSessionByToken', () => {
  it('deletes the session and disconnects its sockets with session_expired', async () => {
    const user = makeUser()
    const session = await createAuthSession({
      tokenHash: hashToken('tok'),
      userId: user.id,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const mine = fakeSocket(session.id)
    const other = fakeSocket('another-session')
    trackSocket(mine)
    trackSocket(other)

    expect(await endSessionByToken('tok')).toBe(user.id)

    expect(mine.disconnected).toBe(true)
    expect(mine.emitted).toContain('session_expired')
    expect(other.disconnected).toBe(false)
    expect(
      db.prepare('SELECT 1 FROM "Session" WHERE "id" = ?').get(session.id),
    ).toBeUndefined()
  })

  it('does nothing for an unknown token', async () => {
    expect(await endSessionByToken('nope')).toBeNull()
  })
})
