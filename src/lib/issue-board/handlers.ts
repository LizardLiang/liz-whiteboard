// src/lib/issue-board/handlers.ts
// The /issues/:boardId Socket.IO namespace. It is receive-only: connecting
// needs VIEWER on the board's project, and the server pushes `issue:changed` /
// `board:changed` (see emit.ts) after a write commits. Clients write through
// the server functions, never over the socket, so there is nothing for a
// VIEWER to be refused here beyond connecting.

import type { Server as SocketIOServer } from 'socket.io'
import { authenticateSocketHandshake } from '@/lib/auth/socket-handshake'
import { ISSUE_VIEWERS_ROOM } from '@/lib/issue-board/emit'
import { requireIssueBoardRole } from '@/lib/auth/require-role'
import { getIssueBoardProjectId } from '@/data/resolve-project'
import {
  bindSocketProject,
  boardNamespaceRegex,
  trackSocket,
} from '@/lib/auth/socket-guard'

export function setupIssueNamespace(ioServer: SocketIOServer): void {
  const issueNsp = ioServer.of(boardNamespaceRegex('issues'))

  issueNsp.use(authenticateSocketHandshake)

  issueNsp.on('connection', async (socket) => {
    const boardId = socket.nsp.name.replace('/issues/', '')
    const userId = socket.data.userId as string | undefined

    if (!userId) {
      socket.disconnect(true)
      return
    }

    // The handshake proved who this is, not that they may see this board.
    if (await requireIssueBoardRole(socket, boardId, 'connection', 'VIEWER')) {
      socket.disconnect(true)
      return
    }

    const projectId = await getIssueBoardProjectId(boardId)
    if (!projectId) {
      socket.disconnect(true)
      return
    }
    bindSocketProject(socket, projectId)
    trackSocket(socket)

    await socket.join(ISSUE_VIEWERS_ROOM)
    socket.emit('connected', { boardId })
  })
}
