// src/lib/auth/socket-registry.ts
// The one registry of live board sockets, so the server can cut a socket when
// its access changes (logout, password reset, membership removal or role
// change). The periodic re-check over it is in ./socket-guard.
//
// A leaf module: the data layer imports it, so it imports nothing from the app
// but the wire names. State sits on globalThis: server functions run in the
// Nitro-built bundle while the namespaces are set up from the raw source copy
// of collaboration.ts, two module instantiations in one process.

import type { SERVER_ERROR_EVENT } from '@/lib/socket-protocol'
import { SESSION_EXPIRED_EVENT } from '@/lib/socket-protocol'

// ─── Live socket registry ───────────────────────────────────────────────────

export interface GuardedSocket {
  connected?: boolean
  data: Record<string, unknown>
  /** The Socket.IO namespace, `/<kind>/<board id>`. */
  nsp?: { name: string }
  disconnect: (close?: boolean) => unknown
  emit: (event: string, ...args: Array<unknown>) => unknown
  on: (event: 'disconnect', listener: () => void) => unknown
}

declare global {
  var __lizGuardedSockets: Set<GuardedSocket> | undefined
}

function registry(): Set<GuardedSocket> {
  globalThis.__lizGuardedSockets ??= new Set()
  return globalThis.__lizGuardedSockets
}

/**
 * Track a connected socket. Call it once `socket.data.userId` is set; the
 * project the socket was admitted to goes in `socket.data.projectId` through
 * `bindSocketProject` after the role check passes.
 */
export function trackSocket(socket: GuardedSocket): void {
  // Gone while the role check was pending: nothing will untrack it later.
  if (socket.connected === false) return
  registry().add(socket)
  socket.on('disconnect', () => {
    registry().delete(socket)
  })
}

/** Record which project the socket was admitted to (after the role check). */
export function bindSocketProject(
  socket: { data: Record<string, unknown> },
  projectId: string,
): void {
  socket.data.projectId = projectId
}

/**
 * Event a cut socket's client is told about first: session_expired when the
 * session really ended (the client shows the sign-in modal), server_error
 * when the server could not check it (the client reconnects).
 */
type CutEvent = typeof SESSION_EXPIRED_EVENT | typeof SERVER_ERROR_EVENT

/** Close a socket, first telling the client why when it is told at all. */
export function cut(socket: GuardedSocket, event?: CutEvent): void {
  if (event) socket.emit(event)
  socket.disconnect(true)
}

/** Cut every tracked socket whose data matches, and count them. */
function cutWhere(
  matches: (data: Record<string, unknown>) => boolean,
  event?: CutEvent,
): number {
  let count = 0
  for (const socket of [...registry()]) {
    if (matches(socket.data)) {
      cut(socket, event)
      count += 1
    }
  }
  return count
}

/**
 * Disconnect every socket of `userId` in `projectId` (member removed or role
 * changed). The socket closes without client-side reconnection; the page
 * reconnects with the new role on reload.
 */
export function disconnectUserFromProject(
  userId: string,
  projectId: string,
): number {
  return cutWhere(
    (data) => data.userId === userId && data.projectId === projectId,
  )
}

/** Disconnect the sockets opened with a browser session that was revoked. */
export function disconnectSession(sessionId: string): number {
  if (!sessionId) return 0
  return cutWhere((data) => data.sessionId === sessionId, SESSION_EXPIRED_EVENT)
}

/** The tracked sockets, for the periodic re-check. */
export function trackedSockets(): ReadonlySet<GuardedSocket> {
  return registry()
}

/**
 * Disconnect every socket of `userId`, on every board (password reset: all of
 * the user's sessions just ended).
 */
export function disconnectUser(userId: string): number {
  return cutWhere((data) => data.userId === userId, SESSION_EXPIRED_EVENT)
}

/**
 * Disconnect the sockets `userId` opened through one app (the user disconnected
 * it). A token that names no app (`appKey` unset) could be any app's, so its
 * socket closes too and is dialled again if its token still holds. Browser
 * sockets stay.
 */
export function disconnectApp(userId: string, appKey: string): number {
  return cutWhere(
    (data) =>
      data.userId === userId &&
      data.viaAgent === true &&
      (data.appKey === undefined || data.appKey === appKey),
    SESSION_EXPIRED_EVENT,
  )
}

/** Empties the registry. For tests only. */
export function _resetSocketRegistryForTests(): void {
  registry().clear()
}
