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
import { RoleLookupFailedError } from '@/lib/auth/require-role'
import { isSocketSessionExpired } from '@/lib/auth/socket-handshake'
import {
  SERVER_ERROR_EVENT,
  SESSION_EXPIRED_EVENT,
} from '@/lib/socket-protocol'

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

/**
 * Event a cut socket's client is told about first: session_expired when the
 * session really ended (the client shows the sign-in modal), server_error
 * when the server could not check it (the client reconnects).
 */
type CutEvent = typeof SESSION_EXPIRED_EVENT | typeof SERVER_ERROR_EVENT

/** Close a socket, first telling the client why when it is told at all. */
function cut(socket: GuardedSocket, event?: CutEvent): void {
  if (event) socket.emit(event)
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
      cut(socket)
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
      cut(socket, SESSION_EXPIRED_EVENT)
      count += 1
    }
  }
  return count
}

/** Session ids still stored and unexpired, looked up in batches. */
function liveSessionIds(sessionIds: Array<string>): Set<string> {
  const live = new Set<string>()
  const now = Date.now()
  const BATCH = 500
  for (let i = 0; i < sessionIds.length; i += BATCH) {
    const chunk = sessionIds.slice(i, i + BATCH)
    const rows = db
      .prepare(
        `SELECT "id", "expiresAt" FROM "Session" WHERE "id" IN (${chunk.map(() => '?').join(',')})`,
      )
      .all(...chunk) as Array<{ id: string; expiresAt: number }>
    for (const row of rows) {
      if (Number(row.expiresAt) > now) live.add(row.id)
    }
  }
  return live
}

/** Run a lookup; on a throw try once more, then let the caller fail closed. */
async function withOneRetry<T>(lookup: () => Promise<T> | T): Promise<T> {
  try {
    return await lookup()
  } catch {
    return await lookup()
  }
}

let recheckInFlight = false

/**
 * Re-check every tracked socket. A socket is cut when:
 *   - its expiry has passed (every socket has one: a cookie session's expiry,
 *     or the 120 s collab-JWT `exp`; an OAuth grant that was revoked stops
 *     minting tokens, so its sockets end at the next expiry);
 *   - its browser session row is gone or expired;
 *   - the user no longer holds VIEWER on the socket's project;
 *   - a lookup it depends on failed twice in a row (fail closed: a revoked
 *     socket must not outlive a database fault).
 * Queries are batched: one Session query for the tick, one role lookup per
 * (user, project) pair. A tick that starts while the previous one still runs
 * does nothing.
 */
export async function recheckTrackedSockets(): Promise<number> {
  if (recheckInFlight) return 0
  recheckInFlight = true
  try {
    let cutCount = 0
    let remaining: Array<GuardedSocket> = []
    for (const socket of [...registry()]) {
      if (isSocketSessionExpired(socket)) {
        cut(socket, SESSION_EXPIRED_EVENT)
        cutCount += 1
      } else {
        remaining.push(socket)
      }
    }

    const sessionIds = [
      ...new Set(
        remaining
          .map((s) => s.data.sessionId)
          .filter((id): id is string => typeof id === 'string' && id !== ''),
      ),
    ]
    if (sessionIds.length > 0) {
      let live: Set<string> | null = null
      try {
        live = await withOneRetry(() => liveSessionIds(sessionIds))
      } catch (error) {
        console.error('[socket-guard] session recheck failed twice', error)
      }
      const stillOpen: Array<GuardedSocket> = []
      for (const socket of remaining) {
        const sid = socket.data.sessionId
        if (typeof sid !== 'string' || sid === '') {
          stillOpen.push(socket)
        } else if (live === null) {
          cut(socket, SERVER_ERROR_EVENT)
          cutCount += 1
        } else if (!live.has(sid)) {
          cut(socket, SESSION_EXPIRED_EVENT)
          cutCount += 1
        } else {
          stillOpen.push(socket)
        }
      }
      remaining = stillOpen
    }

    // One lookup per (user, project) pair, shared by every socket of that pair.
    type RoleCheck = 'allowed' | 'denied' | 'failed'
    const roleChecks = new Map<string, Promise<RoleCheck>>()
    for (const socket of remaining) {
      const projectId = socket.data.projectId
      if (typeof projectId !== 'string') continue
      const key = `${socket.data.userId}:${projectId}`
      if (roleChecks.has(key)) continue
      roleChecks.set(
        key,
        withOneRetry(() =>
          findEffectiveRole(socket.data.userId as string, projectId),
        )
          .then(
            (role): RoleCheck =>
              hasMinimumRole(role, 'VIEWER') ? 'allowed' : 'denied',
          )
          .catch((error): RoleCheck => {
            console.error('[socket-guard] role recheck failed twice', error)
            return 'failed'
          }),
      )
    }
    for (const socket of remaining) {
      const projectId = socket.data.projectId
      if (typeof projectId !== 'string') continue
      const check = await roleChecks.get(`${socket.data.userId}:${projectId}`)
      if (check === 'denied') {
        cut(socket)
        cutCount += 1
      } else if (check === 'failed') {
        cut(socket, SERVER_ERROR_EVENT)
        cutCount += 1
      }
    }
    return cutCount
  } finally {
    recheckInFlight = false
  }
}

/**
 * Admit a freshly connected socket to a board namespace: refuse one whose
 * expiry has already passed, run the namespace's authorisation (which resolves
 * the project id once), bind the project and start tracking. Returns the
 * project id, or null when the socket was disconnected. Every namespace calls
 * this, so the expiry rule and the tracking live in one place.
 */
export async function admitSocket(
  socket: GuardedSocket & { data: Record<string, unknown> },
  authorize: () => Promise<string | null>,
): Promise<string | null> {
  if (isSocketSessionExpired(socket)) {
    cut(socket, SESSION_EXPIRED_EVENT)
    return null
  }
  let projectId: string | null
  try {
    projectId = await authorize()
  } catch (error) {
    if (error instanceof RoleLookupFailedError) {
      cut(socket, SERVER_ERROR_EVENT)
      return null
    }
    throw error
  }
  if (!projectId) {
    socket.disconnect(true)
    return null
  }
  bindSocketProject(socket, projectId)
  trackSocket(socket)
  return projectId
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
