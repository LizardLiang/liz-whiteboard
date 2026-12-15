// src/lib/issue-board/emit.ts
// Push events for the issue board namespace (/issues/:boardId). The events name
// what changed and carry no content: a client that hears one refetches through
// the normal authorised read, so a push can never leak data to a socket that the
// read would refuse.
//
//   issue:changed { boardId, issueIds }   issues were created, edited, moved or removed
//   board:changed { boardId }             the board itself, its states or its labels changed
//
// The live Socket.IO instance is read from globalThis, where initializeSocketIO
// stores it, because server functions run in a different module instantiation
// than src/routes/api/collaboration.ts (see the note above `io` there). In the
// dev Vite process there is no instance: emitting is then a no-op.

import type { Server as SocketIOServer } from 'socket.io'

/** Sockets join this room only after the VIEWER check passes; pushes go to it alone. */
export const ISSUE_VIEWERS_ROOM = 'viewers'

export function issueNamespaceName(boardId: string): string {
  return `/issues/${boardId}`
}

function liveServer(): SocketIOServer | null {
  return (
    (globalThis as { __lizSocketIO?: SocketIOServer }).__lizSocketIO ?? null
  )
}

function emitToBoard(boardId: string, event: string, payload: object): void {
  const server = liveServer()
  if (!server) return
  try {
    server
      .of(issueNamespaceName(boardId))
      .to(ISSUE_VIEWERS_ROOM)
      .emit(event, payload)
  } catch (error) {
    // The write is already committed; a push failure must not fail it.
    console.error(`[issues] could not emit ${event}`, error)
  }
}

export function emitIssueChanged(
  boardId: string,
  issueIds: Array<string>,
): void {
  emitToBoard(boardId, 'issue:changed', { boardId, issueIds })
}

export function emitBoardChanged(boardId: string): void {
  emitToBoard(boardId, 'board:changed', { boardId })
}
