// @vitest-environment node
// Logout cuts the sockets opened with the session it ends.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAuthSession, deleteAuthSession } from '@/data/session'
import { db } from '@/db'
import { endSessionByToken } from '@/lib/auth/logout'
import { hashOpaqueToken } from '@/lib/auth/opaque-token'
import { validateSessionToken } from '@/lib/auth/session'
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
      tokenHash: hashOpaqueToken('tok'),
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

  describe('when the session row cannot be deleted (P-5)', () => {
    afterEach(() => {
      db.exec('DROP TRIGGER IF EXISTS block_session_delete')
    })

    async function sessionWithBlockedDelete() {
      const user = makeUser()
      const session = await createAuthSession({
        tokenHash: hashOpaqueToken('tok'),
        userId: user.id,
        expiresAt: new Date(Date.now() + 60_000),
      })
      db.exec(
        `CREATE TRIGGER block_session_delete BEFORE DELETE ON "Session"
         BEGIN SELECT RAISE(ABORT, 'database is locked'); END`,
      )
      return session
    }

    it('throws, keeps the row, and leaves the sockets open', async () => {
      const session = await sessionWithBlockedDelete()
      const mine = fakeSocket(session.id)
      trackSocket(mine)

      await expect(endSessionByToken('tok')).rejects.toThrow()

      expect(
        db.prepare('SELECT 1 FROM "Session" WHERE "id" = ?').get(session.id),
      ).toBeDefined()
      expect(mine.disconnected).toBe(false)
    })

    it('the best-effort delete used for lazy expiry still swallows the failure', async () => {
      const session = await sessionWithBlockedDelete()
      await expect(deleteAuthSession(session.id)).resolves.toBeUndefined()
      expect(
        db.prepare('SELECT 1 FROM "Session" WHERE "id" = ?').get(session.id),
      ).toBeDefined()
    })

    it('an expired token answers null, not an error, while the delete fails', async () => {
      const user = makeUser()
      await createAuthSession({
        tokenHash: hashOpaqueToken('old'),
        userId: user.id,
        expiresAt: new Date(Date.now() - 60_000),
      })
      db.exec(
        `CREATE TRIGGER block_session_delete BEFORE DELETE ON "Session"
         BEGIN SELECT RAISE(ABORT, 'database is locked'); END`,
      )
      await expect(validateSessionToken('old')).resolves.toBeNull()
    })
  })

  it('does nothing for an unknown token', async () => {
    expect(await endSessionByToken('nope')).toBeNull()
  })
})
