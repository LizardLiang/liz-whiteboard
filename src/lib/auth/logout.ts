// src/lib/auth/logout.ts
// Ending a browser session: delete its row and cut the sockets opened with it.
// Server-only; lives outside the route file so a test can run the real code.

import {
  deleteAuthSessionStrict,
  findAuthSessionByTokenHash,
} from '@/data/session'
import { hashToken } from '@/lib/auth/session'
import { disconnectSession } from '@/lib/auth/socket-guard'

/**
 * Delete the session behind `token` and cut its sockets; returns the user id,
 * or null when no such session. Throws when the row could not be deleted (the
 * token is still valid then, so its sockets stay open and the client is not told the session ended).
 */
export async function endSessionByToken(token: string): Promise<string | null> {
  const session = await findAuthSessionByTokenHash(hashToken(token))
  if (!session) return null
  await deleteAuthSessionStrict(session.id)
  disconnectSession(session.id)
  return session.userId
}
