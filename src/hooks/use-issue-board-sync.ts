// src/hooks/use-issue-board-sync.ts
// Live updates for an issue board page. Connects to /issues/:boardId and, when
// the server says issues or the board changed, refetches the board's queries.
// The push carries no content, so what the page shows still comes through the
// normal authorised read. A field the user is typing in keeps its draft across
// the refetch (useAutosaveField), so a remote save never overwrites it.

import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { io } from 'socket.io-client'
import type { QueryClient } from '@tanstack/react-query'
import { issueAttachmentsKey } from '@/hooks/use-issue-upload'
import {
  SERVER_ERROR_HANDSHAKE,
  createServerErrorRetry,
} from '@/lib/socket-retry'

/** Refetch what a push event made stale. Exported for tests. */
export function applyIssueBoardEvent(
  queryClient: QueryClient,
  boardId: string,
  event: 'issue:changed' | 'board:changed',
  issueIds: Array<string> = [],
): void {
  void queryClient.invalidateQueries({ queryKey: ['issue-board', boardId] })
  if (event === 'issue:changed') {
    for (const issueId of issueIds) {
      void queryClient.invalidateQueries({
        queryKey: issueAttachmentsKey(issueId),
      })
    }
  }
}

export function useIssueBoardSync(boardId: string, enabled = true): void {
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!enabled || !boardId) return

    const socket = io(`/issues/${boardId}`, {
      withCredentials: true,
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      transports: ['websocket', 'polling'],
    })

    socket.on('issue:changed', (payload: { issueIds?: Array<string> }) =>
      applyIssueBoardEvent(
        queryClient,
        boardId,
        'issue:changed',
        payload.issueIds,
      ),
    )
    socket.on('board:changed', () =>
      applyIssueBoardEvent(queryClient, boardId, 'board:changed'),
    )
    // Events sent before the socket was up, or while it was down, are missed:
    // catch up on every (re)connect.
    const catchUp = () => {
      applyIssueBoardEvent(queryClient, boardId, 'board:changed')
      void queryClient.invalidateQueries({ queryKey: ['issue-attachments'] })
    }
    socket.on('connected', catchUp)
    socket.io.on('reconnect', catchUp)

    // The server could not check the session (a database fault): it refuses the
    // handshake with SERVER_ERROR or cuts the socket with server_error.
    // socket.io does not retry either by itself, so retry here; past the cap the
    // page keeps working on its normal reads until it is reloaded.
    const retry = createServerErrorRetry(socket, () => {})
    let serverErrorCut = false
    socket.on('connect', () => {
      serverErrorCut = false
      retry.reset()
    })
    socket.on('server_error', () => {
      serverErrorCut = true
    })
    socket.on('disconnect', (reason) => {
      if (reason === 'io server disconnect' && serverErrorCut) {
        serverErrorCut = false
        retry.schedule()
      }
    })
    socket.on('connect_error', (error) => {
      if (error.message === SERVER_ERROR_HANDSHAKE) retry.schedule()
    })

    return () => {
      retry.cancel()
      socket.disconnect()
    }
  }, [boardId, enabled, queryClient])
}
