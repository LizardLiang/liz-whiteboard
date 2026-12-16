// src/lib/auth/socket-guard.ts
// Hardening shared by the three Socket.IO board namespaces (/whiteboard,
// /canvas, /issues):
//
//   - namespace names are matched against a UUID only, so a client cannot mint
//     child namespaces with arbitrary names;
//   - the Origin of a handshake is checked against an allowlist;
//   - every connected socket is tracked, so a removed member, a downgraded
//     member, a logged-out session or an expired session loses its socket
//     instead of keeping a live feed until the page closes.
//
// The socket registry lives on globalThis: server functions (logout, member
// removal) run in the Nitro-built bundle while the namespaces are set up from
// the raw source copy of collaboration.ts, two module instantiations in one
// process (see the note above `io` in src/routes/api/collaboration.ts).

import type { IncomingMessage } from 'node:http'
import { db } from '@/db'
import { findEffectiveRole } from '@/data/permission'
import { hasMinimumRole } from '@/lib/auth/permissions'

// ─── Namespace names ────────────────────────────────────────────────────────

const UUID_PATTERN =
  '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'

/** Matches `/<prefix>/<uuid>` and nothing else. */
export function boardNamespaceRegex(
  prefix: 'whiteboard' | 'canvas' | 'issues',
): RegExp {
  return new RegExp(`^/${prefix}/${UUID_PATTERN}$`, 'i')
}

// ─── Origin allowlist ───────────────────────────────────────────────────────

function toOrigin(value: string): string | null {
  try {
    return new URL(value.trim()).origin
  } catch {
    return null
  }
}

/**
 * Origins named by configuration: CLIENT_URL (a comma list is allowed) and
 * APP_BASE_URL, the public address the app already advertises.
 */
export function configuredOrigins(
  env: NodeJS.ProcessEnv = process.env,
): Set<string> {
  const origins = new Set<string>()
  const raw = [...(env.CLIENT_URL ?? '').split(','), env.APP_BASE_URL ?? '']
  for (const entry of raw) {
    if (!entry.trim()) continue
    const origin = toOrigin(entry)
    if (origin) origins.add(origin)
  }
  return origins
}

const PRIVATE_HOST =
  /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/i

/**
 * Development origins: any port on localhost or a private LAN address. Only
 * honoured when NODE_ENV is not "production", so a developer can open the dev
 * server from another machine on the LAN, and a production deployment never
 * trusts a LAN origin it did not configure.
 */
function isDevOrigin(origin: string): boolean {
  try {
    return PRIVATE_HOST.test(new URL(origin).hostname)
  } catch {
    return false
  }
}

/**
 * True when a browser at `origin` may use the socket. A missing Origin
 * (a non-browser client such as the MCP server) is allowed: browsers always
 * send Origin on a cross-site socket request, and the handshake still needs a
 * session cookie or a collab JWT. The request's own Host counts as same-origin
 * so a deployment without CLIENT_URL works from its public address.
 */
export function isOriginAllowed(
  origin: string | undefined,
  host: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!origin) return true
  const normalized = toOrigin(origin)
  if (!normalized) return false
  if (configuredOrigins(env).has(normalized)) return true
  if (env.NODE_ENV !== 'production' && isDevOrigin(normalized)) return true
  if (host) {
    try {
      return new URL(normalized).host.toLowerCase() === host.toLowerCase()
    } catch {
      return false
    }
  }
  return false
}

/** engine.io `allowRequest`: refuse a handshake from a foreign Origin. */
export function allowSocketRequest(
  req: IncomingMessage,
  callback: (err: string | null | undefined, success: boolean) => void,
): void {
  const origin = req.headers.origin
  const ok = isOriginAllowed(
    Array.isArray(origin) ? origin[0] : origin,
    req.headers.host,
  )
  callback(ok ? null : 'Origin not allowed', ok)
}

/** The `cors.origin` callback: reflect only configured or dev origins. */
export function corsOrigin(
  origin: string | undefined,
  callback: (err: Error | null, allow?: boolean) => void,
): void {
  if (!origin) return callback(null, true)
  const normalized = toOrigin(origin)
  const allowed =
    normalized !== null &&
    (configuredOrigins().has(normalized) ||
      (process.env.NODE_ENV !== 'production' && isDevOrigin(normalized)))
  callback(null, allowed)
}

// ─── Live socket registry ───────────────────────────────────────────────────

export interface GuardedSocket {
  connected?: boolean
  data: Record<string, unknown>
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

/** Close a socket; a dead session also gets the client's session-expired event. */
function cut(socket: GuardedSocket, sessionEnded: boolean): void {
  if (sessionEnded) socket.emit('session_expired')
  socket.disconnect(true)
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
  let count = 0
  for (const socket of [...registry()]) {
    if (socket.data.userId === userId && socket.data.projectId === projectId) {
      cut(socket, false)
      count += 1
    }
  }
  return count
}

/** Disconnect the sockets opened with a browser session that was revoked. */
export function disconnectSession(sessionId: string): number {
  if (!sessionId) return 0
  let count = 0
  for (const socket of [...registry()]) {
    if (socket.data.sessionId === sessionId) {
      cut(socket, true)
      count += 1
    }
  }
  return count
}

function sessionIsLive(sessionId: string): boolean {
  const row = db
    .prepare('SELECT "expiresAt" FROM "Session" WHERE "id" = ?')
    .get(sessionId) as { expiresAt: number } | undefined
  return row !== undefined && Number(row.expiresAt) > Date.now()
}

/**
 * Re-check every tracked socket: a browser session that is gone or expired, or
 * a user who no longer holds VIEWER on the socket's project, loses the socket.
 * A collab-JWT socket (empty sessionId, the MCP server) has no session row and
 * a 120 s token; only its role is re-checked, as before. A failed lookup keeps
 * the socket for this round and is tried again on the next one.
 */
export async function recheckTrackedSockets(): Promise<number> {
  let cutCount = 0
  for (const socket of [...registry()]) {
    try {
      const sessionId = socket.data.sessionId
      if (typeof sessionId === 'string' && sessionId !== '') {
        if (!sessionIsLive(sessionId)) {
          cut(socket, true)
          cutCount += 1
          continue
        }
      }
      const projectId = socket.data.projectId
      if (typeof projectId === 'string') {
        const role = await findEffectiveRole(
          socket.data.userId as string,
          projectId,
        )
        if (!hasMinimumRole(role, 'VIEWER')) {
          cut(socket, false)
          cutCount += 1
        }
      }
    } catch (error) {
      console.error('[socket-guard] recheck failed for a socket', error)
    }
  }
  return cutCount
}

export const SOCKET_RECHECK_INTERVAL_MS = 60_000

/** Start the periodic re-check. The timer never keeps the process alive. */
export function startSocketRecheck(
  intervalMs: number = SOCKET_RECHECK_INTERVAL_MS,
): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    void recheckTrackedSockets()
  }, intervalMs)
  timer.unref()
  return timer
}
