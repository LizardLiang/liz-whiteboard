// src/hooks/use-issue-board-sync.ts
// Live updates for an issue board page. Connects to /issues/:boardId and, when
// the server says issues or the board changed, refetches the board's queries.
// The push carries no content, so what the page shows still comes through the
// normal authorised read. A field the user is typing in keeps its draft across
// the refetch (useAutosaveField), so a remote save never overwrites it.

import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { io } from 'socket.io-client'
import { toast } from 'sonner'
import type { QueryClient } from '@tanstack/react-query'
import { issueAttachmentsKey } from '@/hooks/use-issue-upload'
import { CONNECTED_EVENT } from '@/lib/socket-protocol'
import { wireServerErrorRetry } from '@/lib/socket-retry'
import { useT } from '@/lib/i18n/use-t'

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
  // A ref, so a language switch does not reconnect the socket.
  const t = useT()
  const tRef = useRef(t)
  useEffect(() => {
    tRef.current = t
  }, [t])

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
    socket.on(CONNECTED_EVENT, catchUp)
    socket.io.on('reconnect', catchUp)

    // The server could not check the session (a database fault): it refuses the
    // handshake with SERVER_ERROR or cuts the socket with server_error.
    // socket.io does not retry either by itself, so retry here, for as long as
    // it takes. A long outage is shown as a toast until a connect succeeds.
    // UNAUTHORIZED shows nothing on purpose: the board's REST reads answer
    // 401 for a session that ended and the page shows its own sign-in message.
    const dismissToast = () => toast.dismiss(LIVE_TOAST_ID)
    const { retry } = wireServerErrorRetry(socket, {
      onLongOutage: () =>
        toast.warning(tRef.current('issues.actions.livePaused'), {
          id: LIVE_TOAST_ID,
          duration: Infinity,
        }),
      onAdmitted: dismissToast,
      onRefused: dismissToast,
      onUnauthorized: dismissToast,
    })
    return () => {
      retry.cancel()
      toast.dismiss(LIVE_TOAST_ID)
      socket.disconnect()
    }
  }, [boardId, enabled, queryClient])
}
