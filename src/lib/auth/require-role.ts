// src/lib/auth/require-role.ts
// Centralized authorization primitives for WebSocket handlers and server functions.
// AD-1: replaces the no-op denyIfInsufficientPermission stub.

import type { EffectiveRole } from '@/data/permission'
import { findEffectiveRole } from '@/data/permission'
import { hasMinimumRole } from '@/lib/auth/permissions'
import { logSampledError } from '@/lib/auth/log-sample'
import { processShared } from '@/lib/process-shared'
import {
  getCanvasBoardProjectId,
  getIssueBoardProjectId,
  getWhiteboardProjectId,
} from '@/data/resolve-project'

// ─────────────────────────────────────────────────────────────────────────────
// Error classes
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Thrown by `requireServerFnRole` when RBAC denies a request.
 * SEC-ERR-01: HTTP 403 with { error: 'FORBIDDEN', message }.
 */
export class ForbiddenError extends Error {
  readonly status = 403 as const
  readonly errorCode = 'FORBIDDEN' as const
  constructor(message = 'You do not have access to this resource.') {
    super(message)
    this.name = 'ForbiddenError'
  }
}

/**
 * Thrown by `createColumnsFn` batch RBAC pre-validate step.
 * SEC-ERR-01 + SEC-BATCH-03: HTTP 403 with { error: 'BATCH_DENIED' }.
 * Message is fixed — no item index, tableId, or projectId is embedded.
 */
export class BatchDeniedError extends Error {
  readonly status = 403 as const
  readonly errorCode = 'BATCH_DENIED' as const
  constructor() {
    super(
      'This batch could not be saved. One or more items target a resource you no longer have access to. Try removing items added in the last few minutes, or save items individually to find which one is blocked.',
    )
    this.name = 'BatchDeniedError'
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// WebSocket error payload type (SEC-ERR-02)
// ─────────────────────────────────────────────────────────────────────────────

export type WSAuthErrorPayload = {
  code: 'FORBIDDEN' | 'BATCH_DENIED'
  event: string
  message: string
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-(userId, event) denial counter (SEC-WS-03)
// In-process, non-durable — resets on server restart.
//
// Size-bounded: at most MAX_DENIAL_ENTRIES entries. When full, the oldest
// entry (first in insertion order) is evicted before inserting a new key.
// This prevents unbounded growth on long-running servers. (Hermes BLOCKER-2)
// ─────────────────────────────────────────────────────────────────────────────

const MAX_DENIAL_ENTRIES = 1_000
const denialCounter = processShared(
  'denialCounter',
  () => new Map<string, number>(),
)

function evictOldestDenial(): void {
  if (denialCounter.size >= MAX_DENIAL_ENTRIES) {
    const oldestKey = denialCounter.keys().next().value
    if (oldestKey !== undefined) {
      denialCounter.delete(oldestKey)
    }
  }
}

function incrementDenialCounter(userId: string, eventName: string): void {
  const key = `${userId}:${eventName}`
  const existing = denialCounter.get(key)
  if (existing === undefined) {
    // New key — evict oldest if at capacity before inserting
    evictOldestDenial()
    denialCounter.set(key, 1)
  } else {
    denialCounter.set(key, existing + 1)
  }
}

/**
 * Return the cumulative denial count for (userId, eventName).
 * Exposed for testing via SEC-WS-03.
 */
export function getDenialCount(userId: string, eventName: string): number {
  return denialCounter.get(`${userId}:${eventName}`) ?? 0
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ─────────────────────────────────────────────────────────────────────────────

function emitAuthDenied(
  socket: { emit: (e: string, p: WSAuthErrorPayload) => void },
  eventName: string,
  code: 'FORBIDDEN' | 'BATCH_DENIED',
): void {
  socket.emit('error', {
    code,
    event: eventName,
    message:
      code === 'BATCH_DENIED'
        ? 'This batch could not be saved. One or more items target a resource you no longer have access to.'
        : 'You do not have access to perform this action.',
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// requireRole — WebSocket handler RBAC guard
// ─────────────────────────────────────────────────────────────────────────────

/**
 * WebSocket handler RBAC guard.
 *
 * Returns `true` if the request was denied (caller should `return` immediately).
 * On denial, emits the canonical SEC-ERR-02 error event on the socket and
 * increments the per-(user, event) denial counter.
 * On role-lookup throw, fails closed (denies) and logs via sampled logger.
 *
 * MEDIUM-2 fix: uses static import of getWhiteboardProjectId (no dynamic import
 * in hot WebSocket path).
 *
 * @param socket  - Socket.IO server-side socket (typed to the minimum required interface)
 * @param whiteboardId - Whiteboard the request targets
 * @param eventName    - Original event name (e.g. 'column:create') for SEC-ERR-02 + log
 * @param minRole      - Minimum effective role required (default: EDITOR)
 */
export async function requireRole(
  socket: {
    data: { userId: string }
    emit: (e: string, p: WSAuthErrorPayload) => void
  },
  whiteboardId: string,
  eventName: string,
  minRole: EffectiveRole = 'EDITOR',
): Promise<boolean> {
  return (
    (await whiteboardProjectIfRole(
      socket,
      whiteboardId,
      eventName,
      minRole,
    )) === null
  )
}

/** Like `requireRole`, but returns the project id when allowed, else null. */
export function whiteboardProjectIfRole(
  socket: {
    data: { userId: string }
    emit: (e: string, p: WSAuthErrorPayload) => void
  },
  whiteboardId: string,
  eventName: string,
  minRole: EffectiveRole = 'EDITOR',
): Promise<string | null> {
  return denyUnlessRole(
    socket,
    () => getWhiteboardProjectId(whiteboardId),
    'whiteboard',
    whiteboardId,
    eventName,
    minRole,
  )
}

/**
 * The canvas-board counterpart of `requireRole` (FigJam canvas engine,
 * Wave 4).
 *
 * A canvas board is a SEPARATE board kind with its own table, so
 * `getWhiteboardProjectId(canvasBoardId)` returns null and `requireRole`
 * would deny every canvas mutation as "not found". This resolves the project
 * through `getCanvasBoardProjectId` instead and then applies the IDENTICAL
 * checks — same fail-closed lookup, same denial counter, same SEC-ERR-02
 * payload, same default of EDITOR. It is a different resolver, not a second
 * authorisation model.
 */
export async function requireCanvasBoardRole(
  socket: {
    data: { userId: string }
    emit: (e: string, p: WSAuthErrorPayload) => void
  },
  boardId: string,
  eventName: string,
  minRole: EffectiveRole = 'EDITOR',
): Promise<boolean> {
  return (
    (await canvasBoardProjectIfRole(socket, boardId, eventName, minRole)) ===
    null
  )
}

/** Like `requireCanvasBoardRole`, but returns the project id when allowed. */
export function canvasBoardProjectIfRole(
  socket: {
    data: { userId: string }
    emit: (e: string, p: WSAuthErrorPayload) => void
  },
  boardId: string,
  eventName: string,
  minRole: EffectiveRole = 'EDITOR',
): Promise<string | null> {
  return denyUnlessRole(
    socket,
    () => getCanvasBoardProjectId(boardId),
    'canvasBoard',
    boardId,
    eventName,
    minRole,
  )
}

/** The issue-board counterpart of `canvasBoardProjectIfRole`: returns the project id when allowed. */
export function issueBoardProjectIfRole(
  socket: {
    data: { userId: string }
    emit: (e: string, p: WSAuthErrorPayload) => void
  },
  boardId: string,
  eventName: string,
  minRole: EffectiveRole = 'EDITOR',
): Promise<string | null> {
  return denyUnlessRole(
    socket,
    () => getIssueBoardProjectId(boardId),
    'issueBoard',
    boardId,
    eventName,
    minRole,
  )
}

/** The role or project lookup behind a connection's admission threw. */
export class RoleLookupFailedError extends Error {
  constructor() {
    super('the role lookup failed')
    this.name = 'RoleLookupFailedError'
  }
}

/**
 * The single RBAC decision the guards above share.
 *
 * Extracted rather than copied: two implementations of "deny unless the user
 * has this role" is exactly how one path ends up missing a check the other
 * has. `resourceLabel` exists only so the warning line keeps saying
 * `whiteboard=` on the whiteboard path — the log format is asserted by
 * TC-RR-14 and is not worth changing to save a parameter.
 */
async function denyUnlessRole(
  socket: {
    data: { userId: string }
    emit: (e: string, p: WSAuthErrorPayload) => void
  },
  resolveProjectId: () => Promise<string | null>,
  resourceLabel: 'whiteboard' | 'canvasBoard' | 'issueBoard',
  resourceId: string,
  eventName: string,
  minRole: EffectiveRole,
): Promise<string | null> {
  const userId = socket.data.userId
  let role: EffectiveRole | null = null
  let projectId: string | null
  try {
    projectId = await resolveProjectId()
    if (!projectId) {
      // SEC-ERR-03: not-found is indistinguishable from unauthorized
      emitAuthDenied(socket, eventName, 'FORBIDDEN')
      incrementDenialCounter(userId, eventName)
      return null
    }
    role = await findEffectiveRole(userId, projectId)
  } catch (error) {
    // AD-6: fail closed on any RBAC lookup error
    logSampledError({
      userId,
      errorClass: 'RBAC_LOOKUP_FAILED',
      message: error instanceof Error ? error.message : String(error),
      eventName,
    })
    // A lookup that failed says nothing about the user's access. At admission
    // the caller cuts the socket with `server_error`, which the client retries;
    // answering FORBIDDEN there would show "access denied" to a user who has
    // access until they reload.
    if (eventName === 'connection') throw new RoleLookupFailedError()
    emitAuthDenied(socket, eventName, 'FORBIDDEN')
    incrementDenialCounter(userId, eventName)
    return null
  }
  if (!hasMinimumRole(role, minRole)) {
    emitAuthDenied(socket, eventName, 'FORBIDDEN')
    incrementDenialCounter(userId, eventName)
    console.warn(
      `[auth] RBAC denied: user=${userId} event=${eventName} ${resourceLabel}=${resourceId} role=${role ?? 'none'} required=${minRole}`,
    )
    return null
  }
  return projectId
}

// ─────────────────────────────────────────────────────────────────────────────
// requireServerFnRole — HTTP server function RBAC guard
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Server function RBAC guard.
 *
 * Throws `ForbiddenError` on denial — callers should not catch this.
 * SEC-ERR-01: matches the HTTP 403 { error: 'FORBIDDEN', message } shape.
 * AD-6: fails closed on any role-lookup throw (rethrows as ForbiddenError).
 * SEC-ERR-03: null projectId (resource not found) is indistinguishable from
 * unauthorized — same ForbiddenError is thrown.
 *
 * @param userId            - Authenticated user id (from requireAuth ctx)
 * @param resourceProjectId - Project id resolved from the resource
 * @param minRole           - Minimum effective role required (default: EDITOR)
 */
export async function requireServerFnRole(
  userId: string,
  resourceProjectId: string | null,
  minRole: EffectiveRole = 'EDITOR',
): Promise<void> {
  if (!resourceProjectId) {
    // SEC-ERR-03: not-found is indistinguishable from unauthorized
    throw new ForbiddenError()
  }
  let role: EffectiveRole | null = null
  try {
    role = await findEffectiveRole(userId, resourceProjectId)
  } catch (error) {
    // AD-6: fail closed — log the raw error server-side, throw generic ForbiddenError
    logSampledError({
      userId,
      errorClass: 'RBAC_LOOKUP_FAILED',
      message: error instanceof Error ? error.message : String(error),
    })
    throw new ForbiddenError()
  }
  if (!hasMinimumRole(role, minRole)) {
    throw new ForbiddenError()
  }
}

/**
 * Require that `folderId` (when given) is a folder of `projectId`.
 *
 * A folder id is a bare UUID, so a request can name a folder from a project
 * the caller has no access to. The role check covers only the project being
 * written to; without this check the board or folder would be filed under a
 * foreign folder. SEC-ERR-03: a missing folder and a foreign folder throw the
 * same ForbiddenError.
 */
export async function assertFolderInProject(
  folderId: string | null | undefined,
  projectId: string,
): Promise<void> {
  if (!folderId) return
  const { getFolderProjectId } = await import('@/data/resolve-project')
  const folderProjectId = await getFolderProjectId(folderId)
  if (folderProjectId !== projectId) {
    throw new ForbiddenError()
  }
}
