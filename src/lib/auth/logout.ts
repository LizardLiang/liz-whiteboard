// src/lib/auth/logout.ts
// Ending a browser session: delete its row and cut the sockets opened with it.
// Server-only; lives outside the route file so a test can run the real code.

import { db } from '@/db'
import { deleteAuthSession } from '@/data/session'
import { hashToken } from '@/lib/auth/session'
import { disconnectSession } from '@/lib/auth/socket-guard'

/** Delete the session behind `token` and cut its sockets; returns the user id, or null when no such session. */
export async function endSessionByToken(token: string): Promise<string | null> {
  const session = db
    .prepare('SELECT "id", "userId" FROM "Session" WHERE "tokenHash" = ?')
    .get(hashToken(token)) as { id: string; userId: string } | undefined
  if (!session) return null
  await deleteAuthSession(session.id)
  disconnectSession(session.id)
  return session.userId
}
