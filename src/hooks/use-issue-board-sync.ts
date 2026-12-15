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

    return () => {
      socket.disconnect()
    }
  }, [boardId, enabled, queryClient])
}
