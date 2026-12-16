// src/hooks/use-collaboration.ts
// WebSocket connection hook for real-time collaboration

import { useCallback, useEffect, useRef, useState } from 'react'
import { io } from 'socket.io-client'
import type { Socket } from 'socket.io-client'
import type { CursorPosition } from '@/data/schema'
import {
  SERVER_ERROR_EVENT,
  SERVER_ERROR_HANDSHAKE,
  SESSION_EXPIRED_EVENT,
  UNAUTHORIZED_HANDSHAKE,
} from '@/lib/socket-protocol'
import { createServerErrorRetry } from '@/lib/socket-retry'

/**
 * How long a write made before the socket finished connecting waits for that
 * connection before it is refused, in milliseconds.
 *
 * Deliberately well inside the 10s ack timeout the mutation hooks wrap every
 * emit in (`ACK_TIMEOUT_MS` in use-canvas-elements.ts). The two must not race:
 * if this were the longer of the pair, a caller would report "The server did
 * not respond" for a write that was still sitting in the queue, and would then
 * get a second ack when this one finally fired. Failing first keeps one
 * outcome per write, and keeps the accurate message.
 *
 * Long enough to cover an ordinary handshake many times over — a local
 * connection completes in tens of milliseconds — and short enough that a user
 * on a dead connection is told promptly rather than watching a change hang.
 */
const PENDING_EMIT_TIMEOUT_MS = 5_000

/**
 * Active collaborator data
 */
export interface ActiveUser {
  userId: string
  cursor?: CursorPosition
  lastActivityAt: string
}

/**
 * Connection state
 */
export type ConnectionState = 'disconnected' | 'connecting' | 'connected'

/**
 * Collaboration hook return value
 */
export interface UseCollaborationReturn {
  socket: Socket | null
  connectionState: ConnectionState
  sessionId: string | null
  activeUsers: Array<ActiveUser>
  isUnauthorized: boolean
  emit: (event: string, data: any, ack?: (res: any) => void) => void
  on: (event: string, handler: (...args: Array<any>) => void) => void
  off: (event: string, handler: (...args: Array<any>) => void) => void
  requestSync: () => void
}

/**
 * WebSocket connection hook for real-time collaboration
 * Connects to /whiteboard/:whiteboardId namespace with authentication
 * Handles reconnection logic automatically
 *
 * @param whiteboardId - Whiteboard UUID to connect to
 * @param userId - Current user UUID for authentication
 * @returns Collaboration state and event handlers
 *
 * @example
 * ```tsx
 * const { socket, connectionState, activeUsers, emit, on, off } = useCollaboration(
 *   whiteboardId,
 *   currentUserId
 * );
 *
 * // Listen for table creation
 * useEffect(() => {
 *   const handler = (table) => {
 *     console.log('Table created:', table);
 *   };
 *   on('table:created', handler);
 *   return () => off('table:created', handler);
 * }, [on, off]);
 *
 * // Emit table creation
 * const createTable = (name: string, x: number, y: number) => {
 *   emit('table:create', { name, positionX: x, positionY: y });
 * };
 * ```
 */
export function useCollaboration(
  whiteboardId: string,
  userId: string,
  onSessionExpired: () => void,
  enabled: boolean = true,
  /**
   * Namespace family to connect to. Defaults to `whiteboard` so every
   * existing caller is unchanged; canvas boards pass `canvas` because they
   * are a separate board kind whose project is resolved from a different
   * table (see src/lib/canvas-board/handlers.ts). The connection lifecycle,
   * reconnection policy and session-expiry handling are identical, which is
   * why this is a parameter rather than a second copy of this hook.
   */
  namespacePrefix: 'whiteboard' | 'canvas' = 'whiteboard',
): UseCollaborationReturn {
  const socketRef = useRef<Socket | null>(null)
  const [connectionState, setConnectionState] =
    useState<ConnectionState>('disconnected')
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [activeUsers, setActiveUsers] = useState<Array<ActiveUser>>([])
  const [isUnauthorized, setIsUnauthorized] = useState(false)

  // Reconnection settings
  const reconnectionAttempts = useRef(0)
  const maxReconnectionAttempts = 5

  // Socket lifecycle effect below intentionally keys off only
  // [whiteboardId, userId, enabled] — adding `onSessionExpired` directly
  // would tear down and reopen the socket connection whenever the caller
  // passes a new function reference (HIGH loop risk on every parent
  // re-render). Route the forward reference through a ref, kept current on
  // every render, so the effect's `session_expired` handler always calls the
  // latest callback without re-running the connect/disconnect lifecycle.
  const onSessionExpiredRef = useRef(onSessionExpired)
  onSessionExpiredRef.current = onSessionExpired

  /**
   * Edits made while the socket is still HANDSHAKING, waiting for the
   * connection that is already on its way.
   *
   * The board is interactive well before the socket finishes connecting: the
   * canvas paints from the server-rendered scene, selection works, and every
   * toolbar is live. `emit` used to answer any write in that window with
   * `DISCONNECTED`, so the optimistic change rolled straight back out and the
   * user got "Not connected. Your change was not saved." for a connection that
   * arrived a few hundred milliseconds later. Clicking a routing button
   * immediately after opening a board reproduced it every time.
   *
   * Queued rather than dropped, and queued HERE rather than left to
   * socket.io's own send buffer. Its buffer also flushes after a long outage,
   * which is exactly the stale replay the fail-fast rule was written to
   * prevent; this one is bounded by `PENDING_EMIT_TIMEOUT_MS` and only ever
   * holds writes made while the socket has never yet connected or is actively
   * reconnecting.
   */
  // True from the transport connect until the server's connected: the socket
  // is up but the server has not registered its handlers yet, so a packet sent
  // now is dropped. Writes in this window wait in the queue too.
  const awaitingAdmissionRef = useRef(false)

  const pendingEmitsRef = useRef<
    Array<{
      event: string
      data: unknown
      ack?: (res: unknown) => void
      timer: ReturnType<typeof setTimeout>
    }>
  >([])

  /**
   * Fail every queued write with the same result `emit` would have returned
   * immediately, and forget it.
   *
   * Called on unmount and when a queued write outlives its own wait. Leaving
   * an ack uncalled is not an option: every optimistic-mutation hook in this
   * app keeps its rollback INSIDE the ack, so a swallowed ack freezes a change
   * on screen that never reached the server.
   */
  const failPendingEmits = useCallback(() => {
    const queued = pendingEmitsRef.current
    pendingEmitsRef.current = []
    for (const entry of queued) {
      clearTimeout(entry.timer)
      entry.ack?.({
        ok: false,
        code: 'DISCONNECTED',
        message: 'Not connected. Your change was not saved.',
      })
    }
  }, [])

  useEffect(() => {
    // R1 (GH #109): public read-only share links (/share/$token) must never
    // open a Socket.IO connection — no read, no write, no presence. `enabled`
    // defaults to true for every existing authenticated caller; the public
    // whiteboard render path is the only caller that passes `false`.
    if (!whiteboardId || !enabled) {
      return
    }

    // Create socket connection
    // NOTE: auth.userId is kept for backwards compat with any client code that
    // reads it, but server-side auth now reads userId from the session cookie.
    // withCredentials ensures the session_token cookie is sent with the handshake.
    setConnectionState('connecting')
    // Reset from any prior connection's denial — otherwise switching to a
    // new whiteboardId the user DOES have access to stays stuck on the
    // access-denied state from the previous whiteboard.
    setIsUnauthorized(false)

    const socket = io(`/${namespacePrefix}/${whiteboardId}`, {
      auth: userId ? { userId } : undefined,
      withCredentials: true,
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      reconnectionAttempts: maxReconnectionAttempts,
      transports: ['websocket', 'polling'],
    })

    socketRef.current = socket

    // Set when the server cut this socket over its own fault, so the disconnect
    // that follows reads as connecting (the amber banner), not a lost
    // connection. Cleared by the next connect.
    let serverErrorCut = false
    // Reconnects after a server fault, with capped, jittered backoff, for as
    // long as it takes. Once the outage is long (`announced`) the banner turns
    // to disconnected and stays so between attempts, until a connect succeeds.
    const serverErrorRetry = createServerErrorRetry(socket, () => {
      console.error('Server still cannot verify the connection - retrying')
      setConnectionState('disconnected')
    })

    // The session ended: the banner turns to disconnected and the sign-in modal
    // shows.
    const expireSession = () => {
      console.warn('Session expired — WebSocket connection closed')
      setConnectionState('disconnected')
      try {
        onSessionExpiredRef.current()
      } catch {
        // TC-MODAL-04: if triggerSessionExpired throws, fall back to hard navigation
        // so the UI is never stuck in a broken state.
        if (typeof window !== 'undefined') {
          window.location.assign(
            `/login?redirect=${encodeURIComponent(window.location.pathname)}`,
          )
        }
      }
    }

    // Connection handlers
    socket.on('connect', () => {
      awaitingAdmissionRef.current = true
      console.log('Connected to whiteboard collaboration')
      setConnectionState('connected')
      // A denial from a connection before this one must not outlive it.
      setIsUnauthorized(false)
      serverErrorCut = false
      reconnectionAttempts.current = 0
    })

    socket.on(
      'connected',
      (data: { sessionId: string; activeUsers: Array<ActiveUser> }) => {
        console.log('Collaboration session established:', data.sessionId)
        // Admitted: only now is the server known to work. A connect that the
        // server then cuts with server_error (its role lookup failed) must keep
        // the backoff, so the retry does not restart at one second each time.
        serverErrorRetry.reset()
        awaitingAdmissionRef.current = false
        setSessionId(data.sessionId)
        setActiveUsers(data.activeUsers)

        // Flush anything written while this connection was still being made, in
        // the order it was written — see `pendingEmitsRef`. Only now: the server
        // registers its event handlers after it admitted the socket, and a
        // packet sent before that has no listener and is dropped. Drained into a
        // local first so an ack that emits again (none does today) cannot append
        // to the array being walked.
        const queued = pendingEmitsRef.current
        pendingEmitsRef.current = []
        for (const entry of queued) {
          clearTimeout(entry.timer)
          if (entry.ack) socket.emit(entry.event, entry.data, entry.ack)
          else socket.emit(entry.event, entry.data)
        }
      },
    )

    socket.on('disconnect', (reason) => {
      awaitingAdmissionRef.current = false
      console.log('Disconnected from whiteboard:', reason)
      setConnectionState(
        serverErrorCut && !serverErrorRetry.announced()
          ? 'connecting'
          : 'disconnected',
      )
      if (reason === 'io server disconnect') {
        // The server cut this socket. With a server_error it is a fault that a
        // fresh handshake may clear: retry. Without one the server refused the
        // connection on purpose (access removed, setup refused): an armed retry
        // from an earlier fault must not keep reconnecting on every focus.
        // socket.io reconnects a transport close or ping timeout by itself, and
        // those leave the retry alone.
        if (serverErrorCut) serverErrorRetry.schedule()
        else serverErrorRetry.cancel()
      }
      setSessionId(null)
    })

    socket.on('connect_error', (error) => {
      console.error('Connection error:', error)
      // The handshake says why it refused. SERVER_ERROR: the server could not
      // check the session, so try again later (socket.io never retries a
      // refused handshake itself). UNAUTHORIZED: the session is gone, so show
      // the sign-in modal instead of waiting on a connection that cannot come.
      if (error.message === SERVER_ERROR_HANDSHAKE) {
        serverErrorCut = true
        if (!serverErrorRetry.announced()) setConnectionState('connecting')
        serverErrorRetry.schedule()
        return
      }
      if (error.message === UNAUTHORIZED_HANDSHAKE) {
        serverErrorRetry.cancel()
        expireSession()
        return
      }
      reconnectionAttempts.current += 1

      if (reconnectionAttempts.current >= maxReconnectionAttempts) {
        console.error('Max reconnection attempts reached')
        setConnectionState('disconnected')
      }
    })

    socket.on('reconnect', (attemptNumber) => {
      console.log(`Reconnected after ${attemptNumber} attempts`)
      setConnectionState('connected')
      reconnectionAttempts.current = 0

      // Request full state sync after reconnection
      socket.emit('sync:request')
    })

    socket.on('reconnect_failed', () => {
      console.error('Reconnection failed')
      setConnectionState('disconnected')
    })

    // Presence event handlers
    socket.on(
      'user:connected',
      (data: { userId: string; sessionId: string }) => {
        console.log('User connected:', data.userId)
        setActiveUsers((prev) => [
          ...prev,
          { userId: data.userId, lastActivityAt: new Date().toISOString() },
        ])
      },
    )

    socket.on('user:disconnected', (data: { userId: string }) => {
      console.log('User disconnected:', data.userId)
      setActiveUsers((prev) =>
        prev.filter((user) => user.userId !== data.userId),
      )
    })

    socket.on(
      'cursor:moved',
      (data: { userId: string; x: number; y: number }) => {
        setActiveUsers((prev) =>
          prev.map((user) =>
            user.userId === data.userId
              ? { ...user, cursor: { x: data.x, y: data.y } }
              : user,
          ),
        )
      },
    )

    // Layout event handlers
    socket.on('layout:compute', (data: { userId: string }) => {
      console.log('Layout computation started by user:', data.userId)
      // UI can show loading indicator
    })

    socket.on(
      'layout:computed',
      (data: {
        positions: Array<{ id: string; x: number; y: number }>
        userId: string
      }) => {
        console.log('Layout computed by user:', data.userId)
        // Positions will be applied via query invalidation
      },
    )

    // Session expired: server signals that the session token is no longer valid
    // (or the handshake refused it, see connect_error above).
    socket.on(SESSION_EXPIRED_EVENT, expireSession)

    // The server cut this socket because it could not check the session (a
    // database fault), not because the session ended. socket.io reconnects a
    // transport close by itself; `io server disconnect` (a DISCONNECT packet)
    // it does not, so the disconnect handler above asks for that one.
    socket.on(SERVER_ERROR_EVENT, () => {
      console.warn('Server could not verify the connection - reconnecting')
      serverErrorCut = true
      if (!serverErrorRetry.announced()) setConnectionState('connecting')
    })

    // Error handler
    socket.on(
      'error',
      (data: {
        event?: string
        error?: string
        code?: 'FORBIDDEN' | 'BATCH_DENIED'
        message: string
      }) => {
        if (data.code === 'BATCH_DENIED') {
          // SEC-BATCH-UX-02: route to banner state — the caller component handles
          // rendering; we log and let the component re-emit via its own error handler.
          console.warn(
            `[auth] BATCH_DENIED on event=${data.event ?? 'unknown'}:`,
            data.message,
          )
        } else if (data.code === 'FORBIDDEN') {
          // SEC-ERR-02: canonical auth denial — toast (components handle this via on/off).
          // When the denial happens on the initial namespace connection (rather than a
          // later gated event like table:create), the server also disconnects the socket
          // (see routes/api/collaboration.ts) — surface that as isUnauthorized so the
          // whiteboard route can render a friendly access-denied state instead of a
          // stuck "Connecting..." indicator.
          console.warn(`[auth] FORBIDDEN on event=${data.event ?? 'unknown'}`)
          if (data.event === 'connection') {
            setIsUnauthorized(true)
          }
        } else {
          // Legacy error shape (AD-5): non-auth errors keep existing logging
          console.error(
            `Collaboration error [${data.event ?? 'unknown'}]:`,
            data.message,
          )
        }
      },
    )

    // Heartbeat: emit every 2 minutes so the server's 5-minute stale-session
    // cleanup never deletes an active session while the tab is open.
    const heartbeatInterval = setInterval(
      () => {
        if (socket.connected) {
          socket.emit('activity:heartbeat', { action: 'heartbeat' })
        }
      },
      2 * 60 * 1000,
    )

    // Cleanup on unmount
    return () => {
      clearInterval(heartbeatInterval)
      serverErrorRetry.cancel()
      console.log('Cleaning up collaboration connection')
      // Before the socket goes, so anything still waiting for a connection
      // that will now never arrive gets its ack and rolls back, rather than
      // leaving an optimistic change frozen on a board being torn down.
      failPendingEmits()
      socket.removeAllListeners()
      socket.disconnect()
      socketRef.current = null
    }
  }, [whiteboardId, userId, enabled, namespacePrefix, failPendingEmits])

  // Emit event to server. An optional ack callback receives the server's
  // acknowledgement (Socket.IO ack) — used by callers that need the persisted
  // entity back (e.g. area:create returns the new area with its real id).
  const emit = useCallback(
    (event: string, data: any, ack?: (res: any) => void) => {
      if (
        socketRef.current &&
        socketRef.current.connected &&
        !awaitingAdmissionRef.current
      ) {
        if (ack) socketRef.current.emit(event, data, ack)
        else socketRef.current.emit(event, data)
        return
      }

      // Still on its way: `active` is socket.io's own answer to "is this
      // socket connected or trying to be", so it covers both the first
      // handshake and an in-flight reconnection, and goes false the moment the
      // client gives up. Hold the write for the connection rather than
      // refusing it — see `pendingEmitsRef` for why this is not socket.io's
      // send buffer.
      if (socketRef.current?.active || awaitingAdmissionRef.current) {
        const entry = {
          event,
          data,
          ack,
          timer: setTimeout(() => {
            const queued = pendingEmitsRef.current
            const index = queued.indexOf(entry)
            if (index === -1) return
            queued.splice(index, 1)
            console.warn(`Cannot emit ${event}: socket never connected`)
            ack?.({
              ok: false,
              code: 'DISCONNECTED',
              message: 'Not connected. Your change was not saved.',
            })
          }, PENDING_EMIT_TIMEOUT_MS),
        }
        pendingEmitsRef.current.push(entry)
        return
      }

      console.warn(`Cannot emit ${event}: socket not connected`)
      // Every optimistic-mutation hook in this app keeps its rollback inside
      // the ack callback, so returning here without calling it is precisely
      // the fire-and-forget behaviour those hooks exist to avoid: the change
      // stays on screen, never reaches the server, and disappears on the next
      // reload with nothing shown to the user. Every existing ack-passing
      // caller (shapes, areas, comments, area:move) already branches on
      // `!res.ok` by rolling back and toasting, so a failure result is the
      // shape they are all written to handle.
      ack?.({
        ok: false,
        code: 'DISCONNECTED',
        message: 'Not connected. Your change was not saved.',
      })
    },
    [],
  )

  // Listen for event from server
  const on = useCallback(
    (event: string, handler: (...args: Array<any>) => void) => {
      if (socketRef.current) {
        socketRef.current.on(event, handler)
      }
    },
    [],
  )

  // Remove event listener
  const off = useCallback(
    (event: string, handler: (...args: Array<any>) => void) => {
      if (socketRef.current) {
        socketRef.current.off(event, handler)
      }
    },
    [],
  )

  // Request full state sync from server
  const requestSync = useCallback(() => {
    if (socketRef.current && socketRef.current.connected) {
      socketRef.current.emit('sync:request')
    }
  }, [])

  return {
    socket: socketRef.current,
    connectionState,
    sessionId,
    activeUsers,
    isUnauthorized,
    emit,
    on,
    off,
    requestSync,
  }
}

/**
 * Throttle function for cursor updates (60Hz = 16ms)
 * @param func - Function to throttle
 * @param delay - Delay in milliseconds
 * @returns Throttled function
 */
export function throttle<T extends (...args: Array<any>) => void>(
  func: T,
  delay: number,
): (...args: Parameters<T>) => void {
  let lastCall = 0
  let timeoutId: NodeJS.Timeout | null = null

  return function (...args: Parameters<T>) {
    const now = Date.now()
    const timeSinceLastCall = now - lastCall

    if (timeSinceLastCall >= delay) {
      lastCall = now
      func(...args)
    } else {
      // Schedule call at the end of delay period
      if (timeoutId) {
        clearTimeout(timeoutId)
      }
      timeoutId = setTimeout(() => {
        lastCall = Date.now()
        func(...args)
      }, delay - timeSinceLastCall)
    }
  }
}

/**
 * Debounce function for text updates (500ms)
 * @param func - Function to debounce
 * @param delay - Delay in milliseconds
 * @returns Debounced function
 */
export function debounce<T extends (...args: Array<any>) => void>(
  func: T,
  delay: number,
): (...args: Parameters<T>) => void {
  let timeoutId: NodeJS.Timeout | null = null

  return function (...args: Parameters<T>) {
    if (timeoutId) {
      clearTimeout(timeoutId)
    }
    timeoutId = setTimeout(() => {
      func(...args)
    }, delay)
  }
}
