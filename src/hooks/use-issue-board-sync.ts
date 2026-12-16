// src/hooks/use-issue-board-sync.ts
// Live updates for an issue board page. Connects to /issues/:boardId and, when
// the server says issues or the board changed, refetches the board's queries.
// The push carries no content, so what the page shows still comes through the
// normal authorised read. A field the user is typing in keeps its draft across
// the refetch (useAutosaveField), so a remote save never overwrites it.

import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { io } from 'socket.io-client'
import { toast } from 'sonner'
import type { QueryClient } from '@tanstack/react-query'
import { issueAttachmentsKey } from '@/hooks/use-issue-upload'
import {
  SERVER_ERROR_EVENT,
  SERVER_ERROR_HANDSHAKE,
  UNAUTHORIZED_HANDSHAKE,
} from '@/lib/socket-protocol'
import { createServerErrorRetry } from '@/lib/socket-retry'

const LIVE_TOAST_ID = 'issue-board-live-updates'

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
    // socket.io does not retry either by itself, so retry here, for as long as
    // it takes. A long outage is shown as a toast until a connect succeeds.
    const retry = createServerErrorRetry(socket, () =>
      toast.warning('Live updates are paused. Reconnecting...', {
        id: LIVE_TOAST_ID,
        duration: Infinity,
      }),
    )
    let serverErrorCut = false
    socket.on('connect', () => {
      serverErrorCut = false
    })
    // Admitted ('connected' follows the server's role check). A connect that is
    // then cut with server_error keeps the backoff.
    socket.on('connected', () => {
      retry.reset()
      toast.dismiss(LIVE_TOAST_ID)
    })
    socket.on(SERVER_ERROR_EVENT, () => {
      serverErrorCut = true
    })
    socket.on('disconnect', (reason) => {
      if (reason === 'io server disconnect') {
        // A cut with server_error is a fault a fresh handshake may clear. A cut
        // without one is a refusal (access removed): an armed retry from an
        // earlier fault must not reconnect on every focus. A transport close is
        // socket.io's own to reconnect and leaves the retry alone.
        if (serverErrorCut) {
          serverErrorCut = false
          retry.schedule()
        } else {
          retry.cancel()
          toast.dismiss(LIVE_TOAST_ID)
        }
      }
    })
    socket.on('connect_error', (error) => {
      if (error.message === SERVER_ERROR_HANDSHAKE) retry.schedule()
      // UNAUTHORIZED shows nothing on purpose: the board's REST reads answer
      // 401 for a session that ended and the page shows its own sign-in
      // message. The retry stops, so a session that ended is not asked again.
      if (error.message === UNAUTHORIZED_HANDSHAKE) {
        retry.cancel()
        toast.dismiss(LIVE_TOAST_ID)
      }
    })

    return () => {
      retry.cancel()
      toast.dismiss(LIVE_TOAST_ID)
      socket.disconnect()
    }
  }, [boardId, enabled, queryClient])
}
