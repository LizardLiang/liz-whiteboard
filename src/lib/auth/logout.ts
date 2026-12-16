// src/lib/auth/logout.ts
// Ending a browser session: delete its row and cut the sockets opened with it.
// Server-only; lives outside the route file so a test can run the real code.

import { deleteAuthSession, findAuthSessionByTokenHash } from '@/data/session'
import { hashToken } from '@/lib/auth/session'
import { disconnectSession } from '@/lib/auth/socket-guard'

/** Delete the session behind `token` and cut its sockets; returns the user id, or null when no such session. */
export async function endSessionByToken(token: string): Promise<string | null> {
  const session = await findAuthSessionByTokenHash(hashToken(token))
  if (!session) return null
  await deleteAuthSession(session.id)
  disconnectSession(session.id)
  return session.userId
}
