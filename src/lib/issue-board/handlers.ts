// src/lib/issue-board/handlers.ts
// The /issues/:boardId Socket.IO namespace. It is receive-only: connecting
// needs VIEWER on the board's project, and the server pushes `issue:changed` /
// `board:changed` (see emit.ts) after a write commits. Clients write through
// the server functions, never over the socket, so there is nothing for a
// VIEWER to be refused here beyond connecting.

import type { Server as SocketIOServer } from 'socket.io'
import { authenticateSocketHandshake } from '@/lib/auth/socket-handshake'
import { ISSUE_VIEWERS_ROOM } from '@/lib/issue-board/emit'
import { issueBoardProjectIfRole } from '@/lib/auth/require-role'
import { admitSocket, boardNamespaceRegex } from '@/lib/auth/socket-guard'
import { CONNECTED_EVENT } from '@/lib/socket-protocol'
import { safeConnectionHandler } from '@/lib/socket-safe'
import { admitUserConnection, refuseConnection } from '@/lib/socket-rate-limit'

export function setupIssueNamespace(ioServer: SocketIOServer): void {
  const issueNsp = ioServer.of(boardNamespaceRegex('issues'))

  issueNsp.use(authenticateSocketHandshake)

  issueNsp.on(
    'connection',
    safeConnectionHandler(async (socket) => {
      const boardId = socket.nsp.name.replace('/issues/', '')
      const userId = socket.data.userId as string | undefined

      if (!userId) {
        socket.disconnect(true)
        return
      }

      // One account's sockets are capped across all three board namespaces.
      if (!admitUserConnection(socket, userId)) {
        refuseConnection(socket, userId)
        return
      }

      // The handshake proved who this is, not that they may see this board.
      const admitted = await admitSocket(socket, () =>
        issueBoardProjectIfRole(socket, boardId, 'connection', 'VIEWER'),
      )
      if (!admitted) return

      await socket.join(ISSUE_VIEWERS_ROOM)
      socket.emit(CONNECTED_EVENT, { boardId })
    }),
  )
}
