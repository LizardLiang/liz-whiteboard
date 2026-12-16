// src/lib/auth/logout.ts
// Ending a browser session: delete its row and cut the sockets opened with it.
// Server-only; lives outside the route file so a test can run the real code.

import {
  deleteAuthSessionStrict,
  findAuthSessionByTokenHash,
} from '@/data/session'
import { parseSessionCookie } from '@/lib/auth/cookies'
import { hashToken } from '@/lib/auth/session'
import { disconnectSession } from '@/lib/auth/socket-guard'

/**
 * Delete the session behind `token` and cut its sockets; returns the user id,
 * or null when no such session. Throws when the row could not be deleted (the
 * token is still valid then, so its sockets stay open and the client is not
 * told the session ended).
 */
export async function endSessionByToken(token: string): Promise<string | null> {
  const session = await findAuthSessionByTokenHash(hashToken(token))
  if (!session) return null
  await deleteAuthSessionStrict(session.id)
  disconnectSession(session.id)
  return session.userId
}

/** The error the logout route throws; its text is for logs, never shown. */
export const LOGOUT_FAILED = 'LOGOUT_FAILED'

/**
 * End the session named by a request's cookie header. Resolves when the caller
 * may clear the cookie (the session is gone, or there never was one). Throws
 * `LOGOUT_FAILED` when the session row survives: the token still works, so the
 * caller must keep the cookie and answer an error instead of "logged out".
 */
export async function endSessionFromCookie(
  cookieHeader: string | null,
): Promise<void> {
  const token = parseSessionCookie(cookieHeader)
  if (!token) return
  try {
    const userId = await endSessionByToken(token)
    if (userId) console.log(`[auth] User logged out: ${userId}`)
  } catch (error) {
    console.error('[auth] Logout failed, session not deleted:', error)
    throw new Error(LOGOUT_FAILED)
  }
}
