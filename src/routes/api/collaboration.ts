// src/routes/api/collaboration.ts
// Socket.IO server integration for real-time collaboration

import { Server as SocketIOServer } from 'socket.io'
import { z } from 'zod'
import type { Server as HTTPServer } from 'node:http'
import type { AreaBounds, CursorPosition } from '@/data/schema'
import type { EffectiveRole } from '@/data/permission'
import type { ChangeContext } from '@/lib/schema-changelog'
import { clientErrorMessage } from '@/lib/client-error'
import {
  SYSTEM,
  acceptBatchId,
  batchIdSchema,
  ensureBatch,
  isSystemContext,
  userContext,
  withBatch,
} from '@/lib/schema-changelog'
import {
  createCollaborationSession,
  deleteCollaborationSession,
  deleteStaleSession,
  findActiveCollaborators,
  updateCollaborationSession,
  updateSessionActivity,
} from '@/data/collaboration'
import {
  areaMoveBroadcastSchema,
  createAreaSchema,
  createColumnSchema,
  createCommentSchema,
  createConnectorSchema,
  createRelationshipSchema,
  createShapeSchema,
  createTableSchema,
  reorderColumnsSchema,
  resolveCommentSchema,
  tableMoveBulkBroadcastSchema,
  updateAreaSchema,
  updateColumnSchema,
  updateCommentSchema,
  updateRelationshipSchema,
  updateShapeSchema,
  updateTableSchema,
} from '@/data/schema'
import {
  DuplicateTableNameError,
  createDiagramTable,
  deleteDiagramTable,
  findDiagramTableById,
  findDiagramTablesByWhiteboardId,
  initDiagramTablePosition,
  updateDiagramTable,
  updateDiagramTablePosition,
} from '@/data/diagram-table'
import { findWhiteboardByIdWithDiagram } from '@/data/whiteboard'
import { ALREADY_EXISTS, AlreadyExistsError } from '@/data/already-exists'
import {
  createArea,
  deleteArea,
  findAreaById,
  moveAreaAndMembers,
  removeTableFromAreas,
  updateArea,
} from '@/data/area'
import { createShape, findShapeById, updateShape } from '@/data/shape'
import {
  createConnector,
  deleteConnector,
  deleteShapeWithConnectors,
  findConnectorById,
} from '@/data/connector'
import {
  cascadeSourceColumnIds,
  createColumn,
  deleteColumn,
  duplicateColumn,
  findColumnById,
  findColumnsByTableId,
  foreignKeyStates,
  reorderColumns,
  updateColumn,
} from '@/data/column'
import {
  createComment,
  deleteComment,
  findCommentById,
  findCommentIdsByTableId,
  resolveComment,
  updateComment,
} from '@/data/comment'
import {
  assertRelationshipEndpointsValid,
  createRelationship,
  deleteRelationship,
  findRelationshipById,
  updateRelationship,
} from '@/data/relationship'
import {
  authenticateSocketHandshake,
  isSocketSessionExpired,
} from '@/lib/auth/socket-handshake'
import { requireRole, whiteboardProjectIfRole } from '@/lib/auth/require-role'
import {
  admitSocket,
  allowSocketRequest,
  boardNamespaceRegex,
  corsOrigin,
  startSocketRecheck,
} from '@/lib/auth/socket-guard'
import { findEffectiveRole } from '@/data/permission'
import { hasMinimumRole } from '@/lib/auth/permissions'
import { getWhiteboardProjectId } from '@/data/resolve-project'
import { setupCanvasNamespace } from '@/lib/canvas-board/handlers'
import { setupIssueNamespace } from '@/lib/issue-board/handlers'
import { startAttachmentSweep } from '@/lib/issue-attachments/sweep'
import {
  guardSocketHandlers,
  safeConnectionHandler,
} from '@/lib/socket-safe'
import { startSessionSweep } from '@/lib/auth/session-sweep'
import { admitUserConnection, refuseConnection } from '@/lib/socket-rate-limit'
import { db } from '@/db'
import {
  CONNECTED_EVENT,
  SERVER_ERROR_EVENT,
  SESSION_EXPIRED_EVENT,
} from '@/lib/socket-protocol'
import {
  createEventLimiter,
  cursorPayloadSchema,
  findForeignAreaIds,
  findForeignTableIds,
  tableMovePayloadSchema,
} from '@/lib/socket-payload'

// ---------------------------------------------------------------------------
// FR-022 — Sender acknowledgement type
// ---------------------------------------------------------------------------

/**
 * Ack callback payload for MCP write tools.
 * Passed as the trailing callback argument when a client emits with emitWithAck.
 * Browser clients emit without a callback (cb is undefined) — always use cb?.().
 */
type AckResult =
  | {
      ok: true
      entity: unknown
      cascade?: {
        relationships?: number
        columns?: number
        connectors?: number
      }
      /** Columns whose `isForeignKey` flag the write changed. */
      columnUpdates?: Array<ForeignKeyState>
    }
  | {
      ok: false
      code:
        | 'VALIDATION_ERROR'
        | typeof ALREADY_EXISTS
        | 'NOT_FOUND'
        | 'FORBIDDEN'
        | 'SESSION_EXPIRED'
        | 'INTERNAL_ERROR'
      message: string
    }

/**
 * The failure code of a create handler. A create that names an id a row on
 * this whiteboard already has is `ALREADY_EXISTS`: refused, the stored row
 * unchanged. An id held on another whiteboard is refused with the generic
 * failure, like any other failed create (src/data/already-exists.ts).
 */
function createFailureCode(
  error: unknown,
): typeof ALREADY_EXISTS | 'VALIDATION_ERROR' {
  return error instanceof AlreadyExistsError
    ? ALREADY_EXISTS
    : 'VALIDATION_ERROR'
}

/**
 * Tell the other clients about a create that is already committed. A throw
 * from the broadcast is logged and swallowed: it must not turn the ack of a
 * stored row into a failure, because a caller that reads the failure as "not
 * stored" would send the create again.
 */
function broadcastCommitted(event: string, emit: () => void): void {
  try {
    emit()
  } catch (error) {
    console.error(`Failed to broadcast ${event}:`, error)
  }
}

type ForeignKeyState = ReturnType<typeof foreignKeyStates>[number]

/**
 * Tell every client that a relationship write changed a column's
 * `isForeignKey` flag, in the shape of a `column:updated` broadcast. Peers get
 * the sender's id as `updatedBy`. The sender gets the same event under
 * `updatedBy: 'system'`, so its client does not skip it as its own echo.
 */
function emitForeignKeyChanges(
  socket: {
    emit: (e: string, p: any) => void
    broadcast: { emit: (e: string, p: any) => void }
  },
  userId: string,
  states: Array<ForeignKeyState>,
): void {
  broadcastCommitted('column:updated', () => {
    for (const state of states) {
      socket.broadcast.emit('column:updated', { ...state, updatedBy: userId })
      socket.emit('column:updated', { ...state, updatedBy: 'system' })
    }
  })
}

/**
 * Report a failed create: log it, emit the `error` event and ack the failure
 * with the code `createFailureCode` picks. `extra` adds fields to the `error`
 * event only.
 */
function ackCreateFailure(
  socket: { emit: (e: string, p: any) => void },
  event: string,
  noun: string,
  error: unknown,
  cb: ((res: AckResult) => void) | undefined,
  extra: Record<string, unknown> = {},
): void {
  console.error(`Failed to create ${noun}:`, error)
  const message = clientErrorMessage(error, `Failed to create ${noun}`)
  const code = createFailureCode(error)
  socket.emit('error', { event, error: code, message, ...extra })
  cb?.({ ok: false, code, message })
}

/**
 * Ack callback payload for the area:move atomic-drag handler
 * (area-atomic-move fix). Unlike AckResult, the success case carries no
 * `entity` — the client already applied the move optimistically during the
 * drag and only needs pass/fail plus a failure reason to roll back on.
 */
type MoveAckResult =
  | { ok: true }
  | {
      ok: false
      code:
        | 'VALIDATION_ERROR'
        | 'NOT_FOUND'
        | 'FORBIDDEN'
        | 'SESSION_EXPIRED'
        | 'INTERNAL_ERROR'
      message: string
    }

/**
 * Socket.IO server instance
 * Initialized on first HTTP server creation
 */
let io: SocketIOServer | null = null

// GH #125/#107 (Phase 6 — systemic module-singleton fix): server.prod.ts
// imports `middleware` from the Vite/Nitro-BUILT `.output` bundle but
// `initializeSocketIO` directly from THIS raw source file — two separate
// module instantiations of this file at runtime, each with its own `io`
// module-local variable above. Nothing in the built bundle's own reachable
// code ever calls `initializeSocketIO` (only server.prod.ts does, from the
// OTHER instantiation), so Rollup's tree-shaking can prove `io` never
// becomes non-null WITHIN that bundle and dead-code-eliminates the entire
// namespace/broadcast setup down to a 9-line stub — silently breaking every
// `emitToWhiteboard`/`broadcastToWhiteboard` call made from a server
// function (this file's `table:created` broadcast for GH #125, and
// `whiteboard:restored` in src/lib/history/handlers.ts for GH #107).
//
// `globalThis` is shared across BOTH module instantiations at runtime (same
// OS process, same V8 isolate) and is opaque to Rollup's static analysis —
// stashing `io` there lets the built copy observe a live, non-null instance
// instead of one that's provably-always-null, so its `getIO()` reads survive
// tree-shaking intact.
declare global {
  var __lizSocketIO: SocketIOServer | undefined
}

/**
 * Initialize Socket.IO server with HTTP server
 * @param httpServer - Node.js HTTP server instance
 * @returns Socket.IO server instance
 */
export function initializeSocketIO(httpServer: HTTPServer): SocketIOServer {
  if (io) {
    return io
  }

  io = new SocketIOServer(httpServer, {
    cors: {
      // Allowlist, not a reflected Origin: see src/lib/auth/socket-guard.ts.
      origin: corsOrigin,
      methods: ['GET', 'POST'],
      credentials: true, // Required for cookies to be sent with handshake
    },
    // The CORS headers only steer the browser; this refuses the handshake.
    allowRequest: allowSocketRequest,
    // Board namespaces are created per attempted name, before auth runs;
    // drop them once their last socket leaves.
    cleanupEmptyChildNamespaces: true,
    transports: ['websocket', 'polling'],
  })
  // Bridge for callers running in a different module instantiation (see the
  // Phase 6 comment above) — e.g. server functions bundled into the built
  // .output chunk.
  globalThis.__lizSocketIO = io

  // Setup namespace pattern for whiteboards (auth middleware applied inside)
  setupWhiteboardNamespace(io)

  // Canvas boards are a SEPARATE board kind and get their own namespace.
  // They cannot share `/whiteboard/:id`: that namespace resolves the project
  // through getWhiteboardProjectId, which returns null for a canvas board id
  // and would deny every canvas event as not-found. Registered here so both
  // server.dev.ts and server.prod.ts pick it up from one call site.
  setupCanvasNamespace(io)

  // Issue boards: receive-only push namespace, see src/lib/issue-board/emit.ts.
  setupIssueNamespace(io)

  // Disconnect sockets whose session ended or whose member role was revoked.
  startSocketRecheck()

  // Attachment storage directory + the 24 h staged-upload sweep.
  startAttachmentSweep()

  // Delete expired login sessions at boot and hourly.
  startSessionSweep()

  // Cleanup stale sessions every 5 minutes
  setInterval(
    async () => {
      try {
        const deletedCount = await deleteStaleSession()
        if (deletedCount > 0) {
          console.log(`Cleaned up ${deletedCount} stale collaboration sessions`)
        }
      } catch (error) {
        console.error('Failed to cleanup stale sessions:', error)
      }
    },
    5 * 60 * 1000,
  )

  console.log('Socket.IO server initialized')
  return io
}

/**
 * Resolves the live Socket.IO instance for exported, server-function-
 * callable helpers (emitToWhiteboard, broadcastToWhiteboard, getSocketIO)
 * that may run in a DIFFERENT module instantiation than the one
 * initializeSocketIO ran in — see the Phase 6 comment above `io`'s
 * declaration. Falls back to the module-local `io` so the raw/initializing
 * copy (and unit tests, which never touch globalThis) keep working
 * unchanged. Socket-handler code inside setupWhiteboardNamespace does NOT
 * need this — it only ever runs in the initialized raw copy and can keep
 * using the local `io`/`ioServer` closures directly.
 */
function getIO(): SocketIOServer | null {
  return globalThis.__lizSocketIO ?? io
}

/**
 * Get Socket.IO server instance
 * @returns Socket.IO server instance or null if not initialized
 */
export function getSocketIO(): SocketIOServer | null {
  return getIO()
}

/**
 * Setup whiteboard namespace with connection handlers
 * Namespace pattern: /whiteboard/:whiteboardId
 */
function setupWhiteboardNamespace(ioServer: SocketIOServer): void {
  // Dynamic namespace for whiteboards
  const whiteboardNsp = ioServer.of(boardNamespaceRegex('whiteboard'))

  // Auth middleware: runs on EVERY connection attempt to this namespace.
  // Shared with the canvas namespace — see src/lib/auth/socket-handshake.ts
  // for the two auth paths (MCP JWT, then browser session cookie) and why
  // there is exactly one copy of them.
  whiteboardNsp.use(authenticateSocketHandshake)

  whiteboardNsp.on(
    'connection',
    safeConnectionHandler(async (socket) => {
      guardSocketHandlers(socket)
      // Extract whiteboard ID from namespace
      const namespace = socket.nsp.name
      const whiteboardId = namespace.replace('/whiteboard/', '')

      // userId is set by the io.use() handshake middleware (authenticated)
      const userId = socket.data.userId as string

      if (!userId) {
        socket.disconnect(true)
        return
      }

      if (!admitUserConnection(socket, userId)) {
        refuseConnection(socket, userId)
        return
      }

      console.log(
        `User ${userId} connected to whiteboard ${whiteboardId} (socket: ${socket.id})`,
      )

      // Authorization check: verify the user has at least VIEWER access to this
      // whiteboard's project before creating any session or emitting any data.
      // The io.use() handshake middleware only validates authentication, not
      // project-level RBAC — any authenticated user could otherwise join any
      // whiteboard's live collab namespace. Reuses whiteboardProjectIfRole (AD-1)
      // so the emitted payload matches the canonical SEC-ERR-02 shape the client
      // expects ({ code: 'FORBIDDEN', event, message }) and fail-closed behavior
      // is shared with every other gated event.
      const admitted = await admitSocket(socket, () =>
        whiteboardProjectIfRole(socket, whiteboardId, 'connection', 'VIEWER'),
      )
      if (!admitted) return

      try {
        // Create collaboration session
        const session = await createCollaborationSession({
          whiteboardId,
          userId,
          socketId: socket.id,
        })

        // Handle disconnection. Registered the moment the session row exists: a
        // throw in anything below disconnects the socket, and this removes the
        // row and tells the peers, instead of leaving ghost presence until the
        // stale-session sweep.
        socket.on('disconnect', async () => {
          console.log(
            `User ${userId} disconnected from whiteboard ${whiteboardId}`,
          )

          try {
            await deleteCollaborationSession(socket.id)
            socket.broadcast.emit('user:disconnected', { userId })
          } catch (error) {
            console.error('Failed to cleanup session on disconnect:', error)
          }
        })

        // Get active collaborators
        const activeUsers = await findActiveCollaborators(whiteboardId)

        // Notify other users of new connection
        socket.broadcast.emit('user:connected', {
          userId,
          sessionId: session.id,
        })

        // Setup event handlers
        setupCollaborationEventHandlers(socket, whiteboardId, userId)

        // Last: the client flushes the writes it queued on this event, so every
        // handler must exist and everything that can throw must have run.
        // Packets sent earlier have no listener and are dropped.
        socket.emit(CONNECTED_EVENT, {
          sessionId: session.id,
          activeUsers: activeUsers
            .filter((s) => s.socketId !== socket.id)
            .map((s) => ({
              userId: s.userId,
              cursor: s.cursor as CursorPosition | null,
              lastActivityAt: s.lastActivityAt.toISOString(),
            })),
        })
      } catch (error) {
        console.error('Failed to setup collaboration session:', error)
        // Past admission, so this is the server's fault (its database), not the
        // user's access: the client reconnects instead of waiting on a reload.
        socket.emit(SERVER_ERROR_EVENT)
        socket.disconnect(true)
      }
    }),
  )
}

async function safeUpdateSessionActivity(socketId: string): Promise<void> {
  try {
    await updateSessionActivity(socketId)
  } catch {
    // stale session — non-fatal
  }
}

/**
 * Check if the session is still valid (in-memory comparison, no DB round-trip).
 * Returns true if expired.
 *
 * Delegates to the shared primitive so the whiteboard and canvas namespaces
 * cannot drift apart on what "expired" means — this used to be a verbatim
 * copy, and the copy failed OPEN on a missing expiry.
 */
function isSessionExpired(socket: any): boolean {
  return isSocketSessionExpired(socket)
}

/**
 * Check that the socket user has at least `minRole` on the whiteboard's project
 * (default: EDITOR, for schema-mutating handlers). Returns true if access was
 * denied (caller should return immediately). On denial, emits the canonical
 * SEC-ERR-02 error event on the socket. Wraps requireRole from
 * src/lib/auth/require-role.ts (AD-1).
 */
async function denyIfInsufficientPermission(
  socket: { data: { userId: string }; emit: (e: string, p: any) => void },
  whiteboardId: string,
  eventName: string,
  minRole: EffectiveRole = 'EDITOR',
): Promise<boolean> {
  return requireRole(socket, whiteboardId, eventName, minRole)
}

/**
 * Setup event handlers for collaboration events. Exported so tests drive the
 * real handlers rather than a copy of them.
 */
export function setupCollaborationEventHandlers(
  socket: any,
  whiteboardId: string,
  userId: string,
): void {
  // The change log's actor, built once per socket. `data.viaAgent` is set by
  // the handshake: true on the MCP JWT path, false for the browser cookie path.
  const baseCtx = userContext(whiteboardId, userId, {
    viaAgent: socket.data?.viaAgent === true,
  })
  // A client may group writes by sending `batchId` (string, 64 characters at
  // most); the server accepts it only when no other whiteboard or user owns it.
  const ctxFor = (data: unknown): ChangeContext => {
    const parsed = batchIdSchema.safeParse(
      (data as { batchId?: unknown } | null | undefined)?.batchId,
    )
    return parsed.success && parsed.data !== undefined
      ? acceptBatchId(baseCtx, parsed.data, 'agent-batch')
      : baseCtx
  }

  // Cursor update (throttled by client to 60Hz)
  const allowCursor = createEventLimiter(60, 1000)
  socket.on('cursor:update', async (data: { x: number; y: number }) => {
    if (isSessionExpired(socket)) {
      socket.disconnect(true)
      return
    }
    if (!allowCursor()) return
    const cursor = cursorPayloadSchema.safeParse(data)
    if (!cursor.success) return
    data = cursor.data
    try {
      // Update cursor position in session
      await updateCollaborationSession(socket.id, {
        cursor: { x: data.x, y: data.y },
      })

      // Broadcast to other users
      socket.broadcast.emit('cursor:moved', {
        userId,
        x: data.x,
        y: data.y,
      })
    } catch (error) {
      console.error('Failed to update cursor:', error)
    }
  })

  // Activity heartbeat
  socket.on('activity:heartbeat', async (_data: { action: string }) => {
    if (isSessionExpired(socket)) {
      socket.disconnect(true)
      return
    }
    try {
      await updateSessionActivity(socket.id)
    } catch (error) {
      console.error('Failed to update activity:', error)
    }
  })

  // Sync request (when client reconnects and needs full state).
  // Re-checks role on every call (not just at connection time) so a member
  // whose access is revoked mid-session loses read access before disconnect.
  // VIEWER minimum — sync is a read, not a mutation.
  socket.on('sync:request', async () => {
    if (
      await denyIfInsufficientPermission(
        socket,
        whiteboardId,
        'sync:request',
        'VIEWER',
      )
    ) {
      return
    }

    try {
      const whiteboard = await findWhiteboardByIdWithDiagram(whiteboardId)

      if (!whiteboard) {
        socket.emit('error', {
          event: 'sync:request',
          error: 'NOT_FOUND',
          message: 'Whiteboard not found',
        })
        return
      }

      socket.emit('sync:data', { whiteboard })
    } catch (error) {
      console.error('Failed to sync whiteboard data:', error)
      socket.emit('error', {
        event: 'sync:request',
        error: 'SYNC_FAILED',
        message: 'Failed to sync whiteboard data',
      })
    }
  })

  // ========================================================================
  // Table mutation events
  // ========================================================================

  // Table creation
  socket.on(
    'table:create',
    async (data: any, cb?: (res: AckResult) => void) => {
      // Check session expiry
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      // Check permission
      if (
        await denyIfInsufficientPermission(socket, whiteboardId, 'table:create')
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        // Validate input
        const validated = createTableSchema.parse({
          ...data,
          whiteboardId,
        })

        // Create table in database
        const table = await createDiagramTable(validated, ctxFor(data))

        // Broadcast to other users
        broadcastCommitted('table:created', () =>
          socket.broadcast.emit('table:created', {
            ...table,
            createdBy: userId,
          }),
        )

        // FR-022: ack to sender (MCP or any emitWithAck caller)
        cb?.({ ok: true, entity: table })
      } catch (error) {
        ackCreateFailure(socket, 'table:create', 'table', error, cb)
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Cross-file table reference changed (LizMeter #83).
  //
  // Creation, re-targeting and deletion all go through server functions (they
  // need same-project validation against the database), so this event carries
  // no payload of its own — it is a signal that the board's references moved,
  // and every other client refetches. Movement is NOT here: a reference is a
  // DiagramTable row and rides the ordinary `table:move` above.
  //
  // Permission is still checked: a VIEWER must not be able to make everyone
  // else refetch on demand.
  socket.on(
    'reference:changed',
    async (_data: unknown, cb?: (res: AckResult) => void) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'reference:changed',
        )
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      socket.broadcast.emit('reference:changed', { whiteboardId, userId })
      cb?.({ ok: true, entity: { whiteboardId } })
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Table position update (dragging)
  socket.on(
    'table:move',
    async (
      data: {
        tableId: string
        positionX: number
        positionY: number
        isInit?: boolean
      },
      cb?: (res: AckResult) => void,
    ) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(socket, whiteboardId, 'table:move')
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      const movePayload = tableMovePayloadSchema.safeParse(data)
      if (!movePayload.success) {
        socket.emit('error', {
          event: 'table:move',
          error: 'VALIDATION_ERROR',
          message: 'Invalid table:move payload',
        })
        cb?.({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: 'Invalid table:move payload',
        })
        return
      }
      data = movePayload.data

      try {
        // Ownership check: verify table belongs to this whiteboard (IDOR prevention)
        const table = await findDiagramTableById(data.tableId)
        if (!table) {
          socket.emit('error', {
            event: 'table:move',
            error: 'NOT_FOUND',
            message: 'Table not found',
            tableId: data.tableId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Table not found' })
          return
        }
        if (table.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'table:move',
            error: 'FORBIDDEN',
            message: 'Table does not belong to this whiteboard',
            tableId: data.tableId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Table does not belong to this whiteboard',
          })
          return
        }

        // First-write-wins guard for client-side position initialization.
        //
        // When isInit=true the client is writing the first non-overlapping
        // position it computed after measuring the rendered node. We use an
        // atomic conditional UPDATE (WHERE positionX IS NULL) to eliminate the
        // TOCTOU race that exists with a read-then-write pattern: two concurrent
        // handlers could both observe positionX=null on the earlier read and
        // both write, making it last-write-wins instead of first-write-wins.
        //
        // initDiagramTablePosition returns { changes, row }:
        //   changes=1 → this caller won; broadcast and ack the written position.
        //   changes=0 → another client already set the position; ack the current
        //               DB value without broadcasting, so all clients converge.
        const isInit = Boolean(data.isInit)
        if (isInit) {
          // SYSTEM context: the first-position write is the server placing a new table, so it logs no event.
          const { changes, row } = await initDiagramTablePosition(
            data.tableId,
            data.positionX,
            data.positionY,
            SYSTEM,
          )
          if (changes > 0) {
            // This client won the race — broadcast so other clients update.
            socket.broadcast.emit('table:moved', {
              tableId: data.tableId,
              positionX: data.positionX,
              positionY: data.positionY,
              updatedBy: userId,
            })
            cb?.({
              ok: true,
              entity: {
                id: data.tableId,
                positionX: data.positionX,
                positionY: data.positionY,
              },
            })
          } else {
            // Another client already initialized — ack the authoritative DB value.
            cb?.({
              ok: true,
              entity: {
                id: data.tableId,
                positionX: row?.positionX ?? null,
                positionY: row?.positionY ?? null,
              },
            })
          }
          await safeUpdateSessionActivity(socket.id)
          return
        }

        // Regular (non-init) move — unconditional update + broadcast.
        await updateDiagramTablePosition(
          data.tableId,
          data.positionX,
          data.positionY,
          ctxFor(data),
        )

        // Broadcast to other users
        socket.broadcast.emit('table:moved', {
          tableId: data.tableId,
          positionX: data.positionX,
          positionY: data.positionY,
          updatedBy: userId,
        })

        // FR-022: ack to sender
        cb?.({
          ok: true,
          entity: {
            id: data.tableId,
            positionX: data.positionX,
            positionY: data.positionY,
          },
        })
      } catch (error) {
        console.error('Failed to move table:', error)
        const message = 'Failed to update table position'
        socket.emit('error', {
          event: 'table:move',
          error: 'UPDATE_FAILED',
          message,
        })
        cb?.({ ok: false, code: 'INTERNAL_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Bulk table position update (Auto Layout broadcast re-emit).
  // Persistence already happened via the updateTablePositionsBulk server function;
  // this handler only fans out the event to other clients in the same whiteboard
  // namespace. The originator's client emits this event after the server function
  // resolves successfully (mirrors the existing single-table table:move pattern).
  // Apollo R2-1: includes the standard auth prelude used by all other handlers.
  socket.on(
    'table:move:bulk',
    async (data: {
      positions: Array<{
        tableId: string
        positionX: number
        positionY: number
      }>
      areas?: Array<AreaBounds>
      userId: string
    }) => {
      // Standard auth prelude — matches every other handler in this file (Apollo R2-1).
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'table:move:bulk',
        )
      )
        return

      // Full schema validation before re-broadcasting.
      // Rejects NaN/Infinity coordinates and non-UUID IDs that would corrupt
      // every collaborator's React Flow canvas (B1 security fix).
      const parsed = tableMoveBulkBroadcastSchema.safeParse(data)
      if (!parsed.success) {
        socket.emit('error', {
          event: 'table:move:bulk',
          error: 'VALIDATION_ERROR',
          message: 'Invalid table:move:bulk payload',
        })
        return
      }

      // Every table must belong to this board: otherwise a client could move
      // another board's tables on its collaborators' canvases.
      if (
        findForeignTableIds(
          whiteboardId,
          parsed.data.positions.map((p) => p.tableId),
        ).length > 0
      ) {
        socket.emit('error', {
          event: 'table:move:bulk',
          error: 'FORBIDDEN',
          message: 'Table does not belong to this whiteboard',
        })
        return
      }

      // Every area must belong to this board too: otherwise a client could
      // resize another board's areas on its collaborators' canvases.
      if (
        findForeignAreaIds(
          whiteboardId,
          (parsed.data.areas ?? []).map((a) => a.id),
        ).length > 0
      ) {
        socket.emit('error', {
          event: 'table:move:bulk',
          error: 'FORBIDDEN',
          message: 'Area does not belong to this whiteboard',
        })
        return
      }

      // Re-broadcast to every OTHER client in this whiteboard namespace.
      // broadcastToWhiteboard excludes the sender by socketId, so the originator
      // does not receive a copy of its own emit.
      // WARNING-5 fix: override the client-supplied userId with the server-validated
      // socket.data.userId (the `userId` in scope here is set from socket.data.userId
      // by the connection handler before setupCollaborationEventHandlers is called).
      broadcastToWhiteboard(whiteboardId, socket.id, 'table:move:bulk', {
        ...parsed.data,
        userId,
      })

      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Table update (name, description, etc.)
  socket.on(
    'table:update',
    async (
      data: { tableId: string; [key: string]: any },
      cb?: (res: AckResult) => void,
    ) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(socket, whiteboardId, 'table:update')
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        const { tableId, ...updateData } = data

        // Ownership check: verify table belongs to this whiteboard (IDOR prevention)
        const tableRecord = await findDiagramTableById(tableId)
        if (!tableRecord) {
          socket.emit('error', {
            event: 'table:update',
            error: 'NOT_FOUND',
            message: 'Table not found',
            tableId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Table not found' })
          return
        }
        if (tableRecord.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'table:update',
            error: 'FORBIDDEN',
            message: 'Table does not belong to this whiteboard',
            tableId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Table does not belong to this whiteboard',
          })
          return
        }

        // Validate input
        const validated = updateTableSchema.parse(updateData)

        // Update table in database
        const updatedTable = await updateDiagramTable(
          tableId,
          validated,
          ctxFor(data),
        )

        // Broadcast to other users
        socket.broadcast.emit('table:updated', {
          tableId,
          ...validated,
          updatedBy: userId,
        })

        // FR-022: ack to sender
        cb?.({ ok: true, entity: updatedTable })
      } catch (error) {
        console.error('Failed to update table:', error)
        const message = clientErrorMessage(error, 'Failed to update table')
        socket.emit('error', {
          event: 'table:update',
          error:
            error instanceof DuplicateTableNameError
              ? 'DUPLICATE_NAME'
              : 'UPDATE_FAILED',
          message,
          tableId: typeof data.tableId === 'string' ? data.tableId : undefined,
        })
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Table deletion
  socket.on(
    'table:delete',
    async (data: { tableId: string }, cb?: (res: AckResult) => void) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(socket, whiteboardId, 'table:delete')
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        // Validate input (HIGH-002: missing UUID validation)
        const { tableId } = z.object({ tableId: z.string().uuid() }).parse(data)

        // Ownership check: verify table belongs to this whiteboard (HIGH-001: IDOR)
        const table = await findDiagramTableById(tableId)
        if (!table) {
          socket.emit('error', {
            event: 'table:delete',
            error: 'NOT_FOUND',
            message: 'Table not found',
            tableId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Table not found' })
          return
        }
        if (table.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'table:delete',
            error: 'FORBIDDEN',
            message: 'Table does not belong to this whiteboard',
            tableId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Table does not belong to this whiteboard',
          })
          return
        }

        // FR-022: count cascade entities before delete (for ack payload)
        const relationshipCount = Number(
          (
            db
              .prepare(
                'SELECT count(*) AS c FROM "Relationship" WHERE "sourceTableId" = ? OR "targetTableId" = ?',
              )
              .get(tableId, tableId) as { c: number }
          ).c,
        )
        const columnCount = Number(
          (
            db
              .prepare('SELECT count(*) AS c FROM "Column" WHERE "tableId" = ?')
              .get(tableId) as { c: number }
          ).c,
        )

        // GH #110: the Comment table's targetTableId FK is ON DELETE CASCADE
        // (schema-sql.ts), so deleting this table silently removes any
        // comment threads anchored to it. Capture the affected root ids
        // BEFORE the delete so peers can be told to drop the pins/badge
        // counts — otherwise they (and the deleter) keep counting threads
        // on a table that no longer exists until their next full refetch.
        const affectedCommentIds = await findCommentIdsByTableId(tableId)

        // Delete table from database (cascade deletes columns and relationships)
        // A client batchId keeps its id; the kind is always table-delete.
        const accepted = ctxFor(data)
        const deleteCtx =
          !isSystemContext(accepted) && accepted.batchId
            ? withBatch(accepted, accepted.batchId, 'table-delete')
            : ensureBatch(accepted, 'table-delete')
        const survivingSources = cascadeSourceColumnIds({ tableId })
        await deleteDiagramTable(tableId, deleteCtx)
        const columnUpdates = foreignKeyStates(survivingSources)

        // GH #106: drop the deleted table from any subject area's membership so
        // no area keeps a dangling member id, and tell peers about the change.
        const affectedAreas = await removeTableFromAreas(
          whiteboardId,
          tableId,
          deleteCtx,
        )
        for (const area of affectedAreas) {
          socket.broadcast.emit('area:updated', {
            areaId: area.id,
            memberTableIds: area.memberTableIds,
            updatedBy: userId,
          })
        }

        // Broadcast to other users
        socket.broadcast.emit('table:deleted', {
          tableId,
          deletedBy: userId,
        })
        emitForeignKeyChanges(socket, userId, columnUpdates)

        // GH #110: tell every client (including the deleter) that these
        // cascade-deleted comment threads are gone. Unlike a direct
        // comment:delete, the deleter's own client never optimistically
        // removed this comment state — deleteTable() only touches table/edge
        // nodes — so this must reach the deleter too, not just peers.
        // emitToWhiteboard hits the whole namespace (sender included);
        // `cascade: true` lets the client's self-skip guard (which exists
        // for the direct-delete optimistic-update case) be bypassed here.
        for (const commentId of affectedCommentIds) {
          emitToWhiteboard(whiteboardId, 'comment:deleted', {
            commentId,
            deletedBy: userId,
            cascade: true,
          })
        }

        // FR-022: ack to sender with cascade counts
        cb?.({
          ok: true,
          entity: { id: tableId },
          cascade: { relationships: relationshipCount, columns: columnCount },
        })
      } catch (error) {
        console.error('Failed to delete table:', error)
        const message = 'Failed to delete table'
        socket.emit('error', {
          event: 'table:delete',
          error: 'DELETE_FAILED',
          message,
          tableId: (data as { tableId?: string } | null)?.tableId,
        })
        cb?.({ ok: false, code: 'INTERNAL_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // ========================================================================
  // Area (subject area) mutation events — GH #106
  // ========================================================================

  // Area creation
  socket.on('area:create', async (data: any, cb?: (res: AckResult) => void) => {
    if (isSessionExpired(socket)) {
      socket.emit(SESSION_EXPIRED_EVENT)
      socket.disconnect(true)
      cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
      return
    }
    if (
      await denyIfInsufficientPermission(socket, whiteboardId, 'area:create')
    ) {
      cb?.({ ok: false, code: 'FORBIDDEN', message: 'Insufficient permission' })
      return
    }

    try {
      const validated = createAreaSchema.parse({ ...data, whiteboardId })
      if (
        findForeignTableIds(whiteboardId, validated.memberTableIds).length > 0
      ) {
        socket.emit('error', {
          event: 'area:create',
          error: 'FORBIDDEN',
          message: 'Area members must belong to this whiteboard',
        })
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Area members must belong to this whiteboard',
        })
        return
      }
      const area = await createArea(validated, ctxFor(data))
      broadcastCommitted('area:created', () =>
        socket.broadcast.emit('area:created', { ...area, createdBy: userId }),
      )
      cb?.({ ok: true, entity: area })
    } catch (error) {
      ackCreateFailure(socket, 'area:create', 'area', error, cb)
      return
    }
    await safeUpdateSessionActivity(socket.id)
  })

  // Area update (rename, recolor, resize/move, membership change)
  socket.on(
    'area:update',
    async (
      data: { areaId: string; [key: string]: any },
      cb?: (res: AckResult) => void,
    ) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(socket, whiteboardId, 'area:update')
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        const { areaId, ...updateData } = data

        // Ownership check: verify area belongs to this whiteboard (IDOR guard)
        const areaRecord = await findAreaById(areaId)
        if (!areaRecord) {
          socket.emit('error', {
            event: 'area:update',
            error: 'NOT_FOUND',
            message: 'Area not found',
            areaId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Area not found' })
          return
        }
        if (areaRecord.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'area:update',
            error: 'FORBIDDEN',
            message: 'Area does not belong to this whiteboard',
            areaId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Area does not belong to this whiteboard',
          })
          return
        }

        const validated = updateAreaSchema.parse(updateData)
        if (
          validated.memberTableIds &&
          findForeignTableIds(whiteboardId, validated.memberTableIds).length > 0
        ) {
          const message = 'Area members must belong to this whiteboard'
          socket.emit('error', {
            event: 'area:update',
            error: 'FORBIDDEN',
            message,
          })
          cb?.({ ok: false, code: 'FORBIDDEN', message })
          return
        }
        const updatedArea = await updateArea(areaId, validated, ctxFor(data))
        socket.broadcast.emit('area:updated', {
          areaId,
          ...validated,
          updatedBy: userId,
        })
        cb?.({ ok: true, entity: updatedArea })
      } catch (error) {
        console.error('Failed to update area:', error)
        const message = clientErrorMessage(error, 'Failed to update area')
        socket.emit('error', {
          event: 'area:update',
          error: 'UPDATE_FAILED',
          message,
        })
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Area atomic move (drag) — area-atomic-move fix for collaborator
  // detachment. Persists the area's new position AND every member table's
  // new position in a single transaction, then rebroadcasts one area:moved
  // event, so peers apply the whole move in one render tick. Replaces the
  // old drag path (area:update + updateTablePositionsBulk HTTP call +
  // table:move:bulk broadcast), which had two separate peer-facing timings
  // and a silent partial-persist-failure gap. area:update remains the event
  // for rename/recolor/resize/membership changes — NOT for drag position.
  socket.on(
    'area:move',
    async (
      data: {
        areaId: string
        positionX: number
        positionY: number
        members: Array<{
          tableId: string
          positionX: number
          positionY: number
        }>
      },
      cb?: (res: MoveAckResult) => void,
    ) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(socket, whiteboardId, 'area:move')
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        // Full schema validation before persisting — rejects NaN/Infinity
        // coordinates and non-UUID ids that would corrupt every
        // collaborator's canvas (mirrors tableMoveBulkBroadcastSchema).
        const parsed = areaMoveBroadcastSchema.safeParse(data)
        if (!parsed.success) {
          const message = 'Invalid area:move payload'
          socket.emit('error', {
            event: 'area:move',
            error: 'VALIDATION_ERROR',
            message,
          })
          cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
          return
        }
        const { areaId, positionX, positionY, members } = parsed.data

        // IDOR guard: the area must belong to this whiteboard, and every
        // member table id must also belong to this whiteboard — mirrors
        // updateTablePositionsBulk's owned-set check (src/lib/server-functions.ts).
        const [areaRecord, ownedTables] = await Promise.all([
          findAreaById(areaId),
          findDiagramTablesByWhiteboardId(whiteboardId),
        ])
        if (!areaRecord) {
          const message = 'Area not found'
          socket.emit('error', {
            event: 'area:move',
            error: 'NOT_FOUND',
            message,
            areaId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message })
          return
        }
        if (areaRecord.whiteboardId !== whiteboardId) {
          const message = 'Area does not belong to this whiteboard'
          socket.emit('error', {
            event: 'area:move',
            error: 'FORBIDDEN',
            message,
            areaId,
          })
          cb?.({ ok: false, code: 'FORBIDDEN', message })
          return
        }
        const ownedIds = new Set(ownedTables.map((t) => t.id))
        const hasForeignMember = members.some((m) => !ownedIds.has(m.tableId))
        if (hasForeignMember) {
          const message = 'Member table does not belong to this whiteboard'
          socket.emit('error', {
            event: 'area:move',
            error: 'FORBIDDEN',
            message,
            areaId,
          })
          cb?.({ ok: false, code: 'FORBIDDEN', message })
          return
        }

        // Persist area + all members atomically (one transaction).
        await moveAreaAndMembers(
          areaId,
          { positionX, positionY },
          members,
          ctxFor(data),
        )

        // Broadcast to peers only AFTER the write succeeds — one event,
        // one render tick, no detachment window.
        socket.broadcast.emit('area:moved', {
          areaId,
          positionX,
          positionY,
          members,
          movedBy: userId,
        })
        cb?.({ ok: true })
      } catch (error) {
        console.error('Failed to move area:', error)
        const message = 'Failed to move area'
        socket.emit('error', {
          event: 'area:move',
          error: 'UPDATE_FAILED',
          message,
          areaId: (data as { areaId?: string } | null)?.areaId,
        })
        cb?.({ ok: false, code: 'INTERNAL_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Area deletion — removes the grouping only; member tables are untouched
  socket.on(
    'area:delete',
    async (data: { areaId: string }, cb?: (res: AckResult) => void) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(socket, whiteboardId, 'area:delete')
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        const { areaId } = z.object({ areaId: z.string().uuid() }).parse(data)

        const area = await findAreaById(areaId)
        if (!area) {
          socket.emit('error', {
            event: 'area:delete',
            error: 'NOT_FOUND',
            message: 'Area not found',
            areaId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Area not found' })
          return
        }
        if (area.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'area:delete',
            error: 'FORBIDDEN',
            message: 'Area does not belong to this whiteboard',
            areaId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Area does not belong to this whiteboard',
          })
          return
        }

        await deleteArea(areaId, ctxFor(data))
        socket.broadcast.emit('area:deleted', { areaId, deletedBy: userId })
        cb?.({ ok: true, entity: { id: areaId } })
      } catch (error) {
        console.error('Failed to delete area:', error)
        const message = 'Failed to delete area'
        socket.emit('error', {
          event: 'area:delete',
          error: 'DELETE_FAILED',
          message,
          areaId: (data as { areaId?: string } | null)?.areaId,
        })
        cb?.({ ok: false, code: 'INTERNAL_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // ========================================================================
  // Shape / Connector mutation events — Phase 1 (shapes-and-connectors)
  //
  // Mirrors the area:* block above structure-for-structure: session-expiry
  // check -> denyIfInsufficientPermission -> ownership lookup -> Zod parse
  // -> data-layer call -> socket.broadcast.emit -> cb?.().
  //
  // Phase-2 pre-compliance (decomposition.md, binding, exactly two
  // conventions and nothing more): every mutator reads the full prior row
  // before writing (src/data/shape.ts, src/data/connector.ts), and every
  // success ack below carries `updatedAt` — for shape:delete/connector:delete
  // this is the PRE-delete row's `updatedAt`, since there is no row left.
  // ========================================================================

  // Shape creation
  socket.on(
    'shape:create',
    async (data: any, cb?: (res: AckResult) => void) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(socket, whiteboardId, 'shape:create')
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        const validated = createShapeSchema.parse({ ...data, whiteboardId })
        const shape = await createShape(validated)
        socket.broadcast.emit('shape:created', { ...shape, createdBy: userId })
        cb?.({ ok: true, entity: shape })
      } catch (error) {
        console.error('Failed to create shape:', error)
        const message = clientErrorMessage(error, 'Failed to create shape')
        socket.emit('error', {
          event: 'shape:create',
          error: 'VALIDATION_ERROR',
          message,
        })
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Shape update (position/size/style/label)
  socket.on(
    'shape:update',
    async (
      data: { shapeId: string; [key: string]: any },
      cb?: (res: AckResult) => void,
    ) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(socket, whiteboardId, 'shape:update')
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        const { shapeId, ...updateData } = data

        // Ownership check: verify shape belongs to this whiteboard (IDOR guard, FR-037)
        const shapeRecord = await findShapeById(shapeId)
        if (!shapeRecord) {
          socket.emit('error', {
            event: 'shape:update',
            error: 'NOT_FOUND',
            message: 'Shape not found',
            shapeId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Shape not found' })
          return
        }
        if (shapeRecord.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'shape:update',
            error: 'FORBIDDEN',
            message: 'Shape does not belong to this whiteboard',
            shapeId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Shape does not belong to this whiteboard',
          })
          return
        }

        const validated = updateShapeSchema.parse(updateData)
        const updatedShape = await updateShape(shapeId, validated)
        // L6: the broadcast carries updatedAt (not just the bare patch) so
        // every peer holds a fresh token for the row it just re-rendered —
        // Phase 2's version-token channel needs no second pass over this
        // handler later.
        socket.broadcast.emit('shape:updated', {
          shapeId,
          ...validated,
          updatedAt: updatedShape.updatedAt,
          updatedBy: userId,
        })
        cb?.({ ok: true, entity: updatedShape })
      } catch (error) {
        console.error('Failed to update shape:', error)
        const message = clientErrorMessage(error, 'Failed to update shape')
        socket.emit('error', {
          event: 'shape:update',
          error: 'UPDATE_FAILED',
          message,
        })
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Shape deletion — atomic cascade over every attached connector (FR-018)
  socket.on(
    'shape:delete',
    async (data: { shapeId: string }, cb?: (res: AckResult) => void) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(socket, whiteboardId, 'shape:delete')
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      const parsed = z.object({ shapeId: z.string().uuid() }).safeParse(data)
      if (!parsed.success) {
        const message = 'Invalid shape:delete payload'
        socket.emit('error', {
          event: 'shape:delete',
          error: 'VALIDATION_ERROR',
          message,
        })
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
        return
      }
      const { shapeId } = parsed.data

      try {
        const shapeRecord = await findShapeById(shapeId)
        if (!shapeRecord) {
          socket.emit('error', {
            event: 'shape:delete',
            error: 'NOT_FOUND',
            message: 'Shape not found',
            shapeId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Shape not found' })
          return
        }
        if (shapeRecord.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'shape:delete',
            error: 'FORBIDDEN',
            message: 'Shape does not belong to this whiteboard',
            shapeId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Shape does not belong to this whiteboard',
          })
          return
        }

        const result = await deleteShapeWithConnectors(shapeId)
        if (!result) {
          // L5: a concurrent delete raced in between the lookup above and
          // this call — NOT_FOUND, never a thrown INTERNAL_ERROR.
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Shape not found' })
          return
        }
        const connectorIds = result.connectors.map((c) => c.id)
        // One broadcast carrying BOTH ids — never two events — so no peer
        // ever transiently renders a connector with a missing endpoint.
        socket.broadcast.emit('shape:deleted', {
          shapeId,
          connectorIds,
          deletedBy: userId,
        })
        cb?.({
          ok: true,
          entity: {
            shapeId,
            connectorIds,
            // Pre-delete updatedAt (pre-compliance) — there is no row left.
            updatedAt: result.shape.updatedAt,
          },
          cascade: { connectors: connectorIds.length },
        })
      } catch (error) {
        console.error('Failed to delete shape:', error)
        const message = 'Failed to delete shape'
        socket.emit('error', {
          event: 'shape:delete',
          error: 'DELETE_FAILED',
          message,
          shapeId,
        })
        cb?.({ ok: false, code: 'INTERNAL_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Connector creation — shape-to-shape only, strict connectionMode
  socket.on(
    'connector:create',
    async (data: any, cb?: (res: AckResult) => void) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'connector:create',
        )
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        const validated = createConnectorSchema.parse({
          ...data,
          whiteboardId,
        })

        // Ownership/IDOR (FR-037): verify BOTH endpoint shapes belong to
        // this whiteboard before attempting the write. The data layer's
        // assertConnectorEndpointsValid re-checks this too (defense in
        // depth), but checking here lets a cross-board attempt ack
        // FORBIDDEN instead of a generic VALIDATION_ERROR.
        const [sourceShape, targetShape] = await Promise.all([
          findShapeById(validated.sourceShapeId),
          findShapeById(validated.targetShapeId),
        ])
        if (
          !sourceShape ||
          sourceShape.whiteboardId !== whiteboardId ||
          !targetShape ||
          targetShape.whiteboardId !== whiteboardId
        ) {
          const message = 'Shape does not belong to this whiteboard'
          socket.emit('error', {
            event: 'connector:create',
            error: 'FORBIDDEN',
            message,
          })
          cb?.({ ok: false, code: 'FORBIDDEN', message })
          return
        }

        const connector = await createConnector(validated)
        socket.broadcast.emit('connector:created', {
          ...connector,
          createdBy: userId,
        })
        cb?.({ ok: true, entity: connector })
      } catch (error) {
        console.error('Failed to create connector:', error)
        const message = clientErrorMessage(error, 'Failed to create connector')
        socket.emit('error', {
          event: 'connector:create',
          error: 'VALIDATION_ERROR',
          message,
        })
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Connector deletion (M1 — a client trigger exists: onEdgesDelete in
  // ReactFlowCanvas). No connector:update in Phase 1.
  socket.on(
    'connector:delete',
    async (data: { connectorId: string }, cb?: (res: AckResult) => void) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'connector:delete',
        )
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      const parsed = z
        .object({ connectorId: z.string().uuid() })
        .safeParse(data)
      if (!parsed.success) {
        const message = 'Invalid connector:delete payload'
        socket.emit('error', {
          event: 'connector:delete',
          error: 'VALIDATION_ERROR',
          message,
        })
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
        return
      }
      const { connectorId } = parsed.data

      try {
        const connectorRecord = await findConnectorById(connectorId)
        if (!connectorRecord) {
          socket.emit('error', {
            event: 'connector:delete',
            error: 'NOT_FOUND',
            message: 'Connector not found',
            connectorId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Connector not found' })
          return
        }
        if (connectorRecord.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'connector:delete',
            error: 'FORBIDDEN',
            message: 'Connector does not belong to this whiteboard',
            connectorId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Connector does not belong to this whiteboard',
          })
          return
        }

        const deleted = await deleteConnector(connectorId)
        socket.broadcast.emit('connector:deleted', {
          connectorId,
          deletedBy: userId,
        })
        cb?.({
          ok: true,
          // Pre-delete updatedAt (pre-compliance) — there is no row left.
          entity: { connectorId, updatedAt: deleted.updatedAt },
        })
      } catch (error) {
        console.error('Failed to delete connector:', error)
        const message = 'Failed to delete connector'
        socket.emit('error', {
          event: 'connector:delete',
          error: 'DELETE_FAILED',
          message,
          connectorId,
        })
        cb?.({ ok: false, code: 'INTERNAL_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // ========================================================================
  // Column mutation events
  // ========================================================================

  // Column creation
  socket.on(
    'column:create',
    async (data: any, cb?: (res: AckResult) => void) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'column:create',
        )
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      let validated: ReturnType<typeof createColumnSchema.parse> | undefined
      try {
        // Validate input
        validated = createColumnSchema.parse(data)

        // Ownership check: verify the target table belongs to this whiteboard (IDOR prevention)
        const ownerTable = await findDiagramTableById(validated.tableId)
        if (!ownerTable || ownerTable.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'column:create',
            error: 'FORBIDDEN',
            message: 'Table does not belong to this whiteboard',
            tableId: validated.tableId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Table does not belong to this whiteboard',
          })
          return
        }

        // Create column in database
        const column = await createColumn(validated, ctxFor(data))

        // Broadcast to other users, and confirm creation back to the
        // originating socket so the client can replace its optimistic temp ID
        // with the real database ID.
        broadcastCommitted('column:created', () => {
          socket.broadcast.emit('column:created', {
            ...column,
            createdBy: userId,
          })
          socket.emit('column:created', { ...column, createdBy: userId })
        })

        // FR-022: ack callback for MCP write tools
        cb?.({ ok: true, entity: column })
      } catch (error) {
        ackCreateFailure(socket, 'column:create', 'column', error, cb, {
          name: validated?.name,
          tableId: validated?.tableId,
        })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Column update
  socket.on(
    'column:update',
    async (
      data: { columnId: string; [key: string]: unknown },
      cb?: (res: AckResult) => void,
    ) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'column:update',
        )
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        const { columnId, ...updateData } = data

        // Ownership check: verify column's table belongs to this whiteboard (IDOR prevention)
        const columnRecord = await findColumnById(columnId)
        if (!columnRecord) {
          socket.emit('error', {
            event: 'column:update',
            error: 'NOT_FOUND',
            message: 'Column not found',
            columnId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Column not found' })
          return
        }
        const ownerTable = await findDiagramTableById(columnRecord.tableId)
        if (!ownerTable || ownerTable.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'column:update',
            error: 'FORBIDDEN',
            message: 'Column does not belong to this whiteboard',
            columnId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Column does not belong to this whiteboard',
          })
          return
        }

        // Validate input
        const validated = updateColumnSchema.parse(updateData)

        // Update column in database
        const column = await updateColumn(columnId, validated, ctxFor(data))

        // Broadcast to other users
        socket.broadcast.emit('column:updated', {
          columnId,
          tableId: column.tableId,
          ...validated,
          updatedBy: userId,
        })

        // FR-022: ack to sender
        cb?.({ ok: true, entity: column })
      } catch (error) {
        console.error('Failed to update column:', error)
        const message = clientErrorMessage(error, 'Failed to update column')
        socket.emit('error', {
          event: 'column:update',
          error: 'UPDATE_FAILED',
          message,
        })
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Column deletion
  socket.on(
    'column:delete',
    async (data: { columnId: string }, cb?: (res: AckResult) => void) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'column:delete',
        )
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        // Get column before deletion to know tableId
        const column = await findColumnById(data.columnId)
        if (!column) {
          socket.emit('error', {
            event: 'column:delete',
            error: 'NOT_FOUND',
            message: 'Column not found',
            columnId: data.columnId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Column not found' })
          return
        }

        // Ownership check: verify column's table belongs to this whiteboard (IDOR prevention)
        const ownerTable = await findDiagramTableById(column.tableId)
        if (!ownerTable || ownerTable.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'column:delete',
            error: 'FORBIDDEN',
            message: 'Column does not belong to this whiteboard',
            columnId: data.columnId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Column does not belong to this whiteboard',
          })
          return
        }

        // FR-022: count cascade relationships before delete
        const relationshipCount = Number(
          (
            db
              .prepare(
                'SELECT count(*) AS c FROM "Relationship" WHERE "sourceColumnId" = ? OR "targetColumnId" = ?',
              )
              .get(data.columnId, data.columnId) as { c: number }
          ).c,
        )

        // Delete column from database (cascade deletes relationships)
        const survivingSources = cascadeSourceColumnIds({
          columnId: data.columnId,
        })
        await deleteColumn(data.columnId, ctxFor(data))
        const columnUpdates = foreignKeyStates(survivingSources)

        // Broadcast to other users
        socket.broadcast.emit('column:deleted', {
          columnId: data.columnId,
          tableId: column.tableId,
          deletedBy: userId,
        })
        emitForeignKeyChanges(socket, userId, columnUpdates)

        // FR-022: ack to sender with cascade count
        cb?.({
          ok: true,
          entity: { id: data.columnId },
          cascade: { relationships: relationshipCount },
          columnUpdates,
        })
      } catch (error) {
        console.error('Failed to delete column:', error)
        const message = clientErrorMessage(error, 'Failed to delete column')
        socket.emit('error', {
          event: 'column:delete',
          error: 'DELETE_FAILED',
          message,
        })
        cb?.({ ok: false, code: 'INTERNAL_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Column reorder
  socket.on(
    'column:reorder',
    async (data: unknown, cb?: (res: AckResult) => void) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'column:reorder',
        )
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        // Validate input with Zod schema
        const validated = reorderColumnsSchema.parse(data)
        const { tableId, orderedColumnIds } = validated

        // W5 (M6): parallelise the two independent reads — ownership check and
        // column fetch do not depend on each other's result.
        // Trade-off: one wasted column query when ownership fails (rare path).
        // This halves p50 latency on the happy path.
        const [table, currentColumns] = await Promise.all([
          findDiagramTableById(tableId),
          findColumnsByTableId(tableId),
        ])

        // IDOR check: tableId must belong to this whiteboard
        if (!table) {
          socket.emit('error', {
            event: 'column:reorder',
            error: 'FORBIDDEN',
            message: 'Table not found',
            tableId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Table not found' })
          return
        }
        if (table.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'column:reorder',
            error: 'FORBIDDEN',
            message: 'Table does not belong to this whiteboard',
            tableId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Table does not belong to this whiteboard',
          })
          return
        }
        const currentColumnIds = new Set(currentColumns.map((c) => c.id))

        // Validate: every supplied ID must belong to this table
        const seenIds = new Set<string>()
        for (const id of orderedColumnIds) {
          if (!currentColumnIds.has(id)) {
            socket.emit('error', {
              event: 'column:reorder',
              error: 'VALIDATION_FAILED',
              message: `Column ${id} does not belong to table ${tableId}`,
              tableId,
            })
            cb?.({
              ok: false,
              code: 'VALIDATION_ERROR',
              message: `Column ${id} does not belong to table ${tableId}`,
            })
            return
          }
          if (seenIds.has(id)) {
            socket.emit('error', {
              event: 'column:reorder',
              error: 'VALIDATION_FAILED',
              message: `Duplicate column ID ${id} in orderedColumnIds`,
              tableId,
            })
            cb?.({
              ok: false,
              code: 'VALIDATION_ERROR',
              message: `Duplicate column ID ${id} in orderedColumnIds`,
            })
            return
          }
          seenIds.add(id)
        }

        // FM-07 merge: append any columns the client omitted, in ascending existing-order
        const suppliedSet = new Set(orderedColumnIds)
        const missingColumns = currentColumns
          .filter((c) => !suppliedSet.has(c.id))
          .sort((a, b) => a.order - b.order)
        const mergedOrderedIds = [
          ...orderedColumnIds,
          ...missingColumns.map((c) => c.id),
        ]

        // Persist via single Prisma transaction (REQ-03)
        await reorderColumns(tableId, mergedOrderedIds, ctxFor(data))

        // Broadcast the merged order to all other clients
        socket.broadcast.emit('column:reordered', {
          tableId,
          orderedColumnIds: mergedOrderedIds,
          reorderedBy: userId,
        })

        // Ack to originating socket only (not broadcast)
        socket.emit('column:reorder:ack', {
          tableId,
          orderedColumnIds: mergedOrderedIds,
        })

        // FR-022: ack callback for MCP write tools
        cb?.({
          ok: true,
          entity: { tableId, orderedColumnIds: mergedOrderedIds },
        })
      } catch (error) {
        console.error('Failed to reorder columns:', error)
        socket.emit('error', {
          event: 'column:reorder',
          error: 'UPDATE_FAILED',
          message: clientErrorMessage(error, 'Failed to reorder columns'),
        })
        cb?.({
          ok: false,
          code: 'VALIDATION_ERROR',
          message: clientErrorMessage(error, 'Failed to reorder columns'),
        })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Column duplicate
  socket.on('column:duplicate', async (data: { columnId: string }) => {
    if (isSessionExpired(socket)) {
      socket.emit(SESSION_EXPIRED_EVENT)
      socket.disconnect(true)
      return
    }
    if (
      await denyIfInsufficientPermission(
        socket,
        whiteboardId,
        'column:duplicate',
      )
    )
      return

    try {
      // Validate input
      const { columnId } = z.object({ columnId: z.string().uuid() }).parse(data)

      // Load source column to verify ownership (IDOR prevention)
      const sourceColumn = await findColumnById(columnId)
      if (!sourceColumn) {
        socket.emit('error', {
          event: 'column:duplicate',
          error: 'NOT_FOUND',
          message: 'Column not found',
          columnId,
        })
        return
      }
      const ownerTable = await findDiagramTableById(sourceColumn.tableId)
      if (!ownerTable || ownerTable.whiteboardId !== whiteboardId) {
        socket.emit('error', {
          event: 'column:duplicate',
          error: 'FORBIDDEN',
          message: 'Column does not belong to this whiteboard',
          columnId,
        })
        return
      }

      // Perform the duplicate (shifts siblings + creates new column)
      const newColumn = await duplicateColumn(columnId, ctxFor(data))

      // The payload broadcast includes the siblings that shifted so clients can
      // re-sort without a full refetch.  We embed the new column and the
      // sourceOrder so clients know where to insert it.
      const broadcastPayload = {
        column: { ...newColumn, createdBy: userId },
        sourceColumnId: columnId,
        tableId: newColumn.tableId,
        createdBy: userId,
      }

      // Broadcast to all other users
      socket.broadcast.emit('column:duplicated', broadcastPayload)

      // Confirm back to originating socket so it can replace the optimistic entry
      socket.emit('column:duplicated', broadcastPayload)
    } catch (error) {
      console.error('Failed to duplicate column:', error)
      socket.emit('error', {
        event: 'column:duplicate',
        error: 'DUPLICATE_FAILED',
        message: clientErrorMessage(error, 'Failed to duplicate column'),
        columnId: (data as { columnId?: string } | null)?.columnId,
      })
      return
    }
    await safeUpdateSessionActivity(socket.id)
  })

  // ========================================================================
  // Relationship mutation events
  // ========================================================================

  // Relationship creation
  socket.on(
    'relationship:create',
    async (data: any, cb?: (res: AckResult) => void) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'relationship:create',
        )
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        // Validate input
        const validated = createRelationshipSchema.parse({
          ...data,
          whiteboardId,
        })

        // Create relationship in database
        const relationship = await createRelationship(validated, ctxFor(data))
        const columnUpdates = foreignKeyStates([relationship.sourceColumnId])

        // Broadcast to other users
        broadcastCommitted('relationship:created', () =>
          socket.broadcast.emit('relationship:created', {
            ...relationship,
            createdBy: userId,
          }),
        )
        emitForeignKeyChanges(socket, userId, columnUpdates)

        // FR-022: ack to sender
        cb?.({ ok: true, entity: relationship, columnUpdates })
      } catch (error) {
        ackCreateFailure(
          socket,
          'relationship:create',
          'relationship',
          error,
          cb,
        )
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Relationship update
  socket.on(
    'relationship:update',
    async (
      data: { relationshipId: string; [key: string]: any },
      cb?: (res: AckResult) => void,
    ) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'relationship:update',
        )
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        const { relationshipId, ...updateData } = data

        // Ownership check: verify relationship belongs to this whiteboard (IDOR prevention)
        const relationship = await findRelationshipById(relationshipId)
        if (!relationship) {
          socket.emit('error', {
            event: 'relationship:update',
            error: 'NOT_FOUND',
            message: 'Relationship not found',
            relationshipId,
          })
          cb?.({
            ok: false,
            code: 'NOT_FOUND',
            message: 'Relationship not found',
          })
          return
        }
        if (relationship.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'relationship:update',
            error: 'FORBIDDEN',
            message: 'Relationship does not belong to this whiteboard',
            relationshipId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Relationship does not belong to this whiteboard',
          })
          return
        }

        // Validate input
        const validated = updateRelationshipSchema.parse(updateData)

        // Apollo SA-2: Merged-endpoint referential-integrity validation
        // Run whenever any endpoint field is present in the update.
        const endpointFields = [
          'sourceTableId',
          'targetTableId',
          'sourceColumnId',
          'targetColumnId',
        ] as const
        const hasEndpointChange = endpointFields.some(
          (f) => validated[f] !== undefined,
        )
        if (hasEndpointChange) {
          // Compute merged endpoints (patch overrides current values)
          const mergedEndpoints = {
            sourceTableId:
              validated.sourceTableId ?? relationship.sourceTableId,
            targetTableId:
              validated.targetTableId ?? relationship.targetTableId,
            sourceColumnId:
              validated.sourceColumnId ?? relationship.sourceColumnId,
            targetColumnId:
              validated.targetColumnId ?? relationship.targetColumnId,
            whiteboardId: relationship.whiteboardId,
          }
          try {
            await assertRelationshipEndpointsValid(mergedEndpoints)
          } catch (integrityError) {
            console.error('relationship:update integrity check failed:', integrityError)
            const message = clientErrorMessage(
              integrityError,
              'Referential integrity violation',
            )
            socket.emit('error', {
              event: 'relationship:update',
              error: 'VALIDATION_ERROR',
              message,
              relationshipId,
            })
            cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
            return
          }
        }

        // Update relationship in database
        const updatedRelationship = await updateRelationship(
          relationshipId,
          validated,
          ctxFor(data),
        )
        const columnUpdates = foreignKeyStates([
          relationship.sourceColumnId,
          updatedRelationship.sourceColumnId,
        ])

        // Broadcast to other users
        socket.broadcast.emit('relationship:updated', {
          relationshipId,
          ...validated,
          updatedBy: userId,
        })
        emitForeignKeyChanges(socket, userId, columnUpdates)

        // FR-022: ack to sender
        cb?.({ ok: true, entity: updatedRelationship, columnUpdates })
      } catch (error) {
        console.error('Failed to update relationship:', error)
        const message = clientErrorMessage(
          error,
          'Failed to update relationship',
        )
        socket.emit('error', {
          event: 'relationship:update',
          error: 'UPDATE_FAILED',
          message,
          relationshipId: data.relationshipId,
        })
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Relationship deletion
  socket.on(
    'relationship:delete',
    async (data: { relationshipId: string }, cb?: (res: AckResult) => void) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'relationship:delete',
        )
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      let relationshipId: string | undefined
      try {
        // Validate input: UUID format required
        const parsed = z
          .object({ relationshipId: z.string().uuid() })
          .safeParse(data)
        if (!parsed.success) {
          socket.emit('error', {
            event: 'relationship:delete',
            error: 'VALIDATION_ERROR',
            message: 'Invalid relationshipId: must be a UUID',
            relationshipId: data.relationshipId,
          })
          cb?.({
            ok: false,
            code: 'VALIDATION_ERROR',
            message: 'Invalid relationshipId: must be a UUID',
          })
          return
        }
        relationshipId = parsed.data.relationshipId

        // Ownership check: verify relationship belongs to this whiteboard (IDOR prevention)
        const relationship = await findRelationshipById(relationshipId)
        if (!relationship) {
          socket.emit('error', {
            event: 'relationship:delete',
            error: 'NOT_FOUND',
            message: 'Relationship not found',
            relationshipId,
          })
          cb?.({
            ok: false,
            code: 'NOT_FOUND',
            message: 'Relationship not found',
          })
          return
        }
        if (relationship.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'relationship:delete',
            error: 'FORBIDDEN',
            message: 'Relationship does not belong to this whiteboard',
            relationshipId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Relationship does not belong to this whiteboard',
          })
          return
        }

        // Delete relationship from database
        await deleteRelationship(relationshipId, ctxFor(data))
        const columnUpdates = foreignKeyStates([relationship.sourceColumnId])

        // Broadcast to other users
        socket.broadcast.emit('relationship:deleted', {
          relationshipId,
          deletedBy: userId,
        })
        emitForeignKeyChanges(socket, userId, columnUpdates)

        // FR-022: ack to sender
        cb?.({ ok: true, entity: { id: relationshipId }, columnUpdates })
      } catch (error) {
        console.error('Failed to delete relationship:', error)
        const message = 'Failed to delete relationship'
        socket.emit('error', {
          event: 'relationship:delete',
          error: 'DELETE_FAILED',
          message,
          relationshipId:
            relationshipId ??
            (data as { relationshipId?: string } | null)?.relationshipId,
        })
        cb?.({ ok: false, code: 'INTERNAL_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // ========================================================================
  // Comment mutation events (canvas comments/annotations, GH #110)
  // ========================================================================
  // Default RBAC on denyIfInsufficientPermission is EDITOR — every comment
  // handler below passes 'VIEWER' explicitly so viewers can participate in
  // discussion without write access to the diagram itself.

  // Comment creation (root thread anchor, or a reply when parentId is set)
  socket.on(
    'comment:create',
    async (data: any, cb?: (res: AckResult) => void) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'comment:create',
          'VIEWER',
        )
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        // IDOR guard: a reply's parent must belong to this whiteboard.
        if (data?.parentId) {
          const parent = await findCommentById(data.parentId)
          if (!parent || parent.whiteboardId !== whiteboardId) {
            const message = 'Parent comment not found on this whiteboard'
            socket.emit('error', {
              event: 'comment:create',
              error: 'NOT_FOUND',
              message,
            })
            cb?.({ ok: false, code: 'NOT_FOUND', message })
            return
          }
        }
        // IDOR guard: a table-anchored root must target a table on this
        // whiteboard (createComment's own schema parse validates shape only).
        if (!data?.parentId && data?.targetType === 'table') {
          const table = await findDiagramTableById(data.targetTableId)
          if (!table || table.whiteboardId !== whiteboardId) {
            const message = 'Target table not found on this whiteboard'
            socket.emit('error', {
              event: 'comment:create',
              error: 'NOT_FOUND',
              message,
            })
            cb?.({ ok: false, code: 'NOT_FOUND', message })
            return
          }
        }

        const validated = createCommentSchema.parse({ ...data, whiteboardId })
        const comment = await createComment(validated, userId)
        socket.broadcast.emit('comment:created', {
          ...comment,
          createdBy: userId,
        })
        cb?.({ ok: true, entity: comment })
      } catch (error) {
        console.error('Failed to create comment:', error)
        const message = clientErrorMessage(error, 'Failed to create comment')
        socket.emit('error', {
          event: 'comment:create',
          error: 'VALIDATION_ERROR',
          message,
        })
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Comment edit (body only) — author-only
  socket.on(
    'comment:update',
    async (
      data: { commentId: string; body: string },
      cb?: (res: AckResult) => void,
    ) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'comment:update',
          'VIEWER',
        )
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        const { commentId } = data
        const record = await findCommentById(commentId)
        if (!record) {
          socket.emit('error', {
            event: 'comment:update',
            error: 'NOT_FOUND',
            message: 'Comment not found',
            commentId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Comment not found' })
          return
        }
        if (record.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'comment:update',
            error: 'FORBIDDEN',
            message: 'Comment does not belong to this whiteboard',
            commentId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Comment does not belong to this whiteboard',
          })
          return
        }
        if (record.authorId !== userId) {
          socket.emit('error', {
            event: 'comment:update',
            error: 'FORBIDDEN',
            message: 'Only the author may edit this comment',
            commentId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Only the author may edit this comment',
          })
          return
        }

        const validated = updateCommentSchema.parse({ body: data.body })
        const updated = await updateComment(commentId, validated)
        socket.broadcast.emit('comment:updated', {
          commentId,
          body: updated.body,
          updatedBy: userId,
        })
        cb?.({ ok: true, entity: updated })
      } catch (error) {
        console.error('Failed to update comment:', error)
        const message = clientErrorMessage(error, 'Failed to update comment')
        socket.emit('error', {
          event: 'comment:update',
          error: 'VALIDATION_ERROR',
          message,
        })
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Resolve / reopen a root comment thread — VIEWER+
  socket.on(
    'comment:resolve',
    async (
      data: { commentId: string; resolved: boolean },
      cb?: (res: AckResult) => void,
    ) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'comment:resolve',
          'VIEWER',
        )
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        const { commentId, resolved } = resolveCommentSchema.parse(data)
        const record = await findCommentById(commentId)
        if (!record) {
          socket.emit('error', {
            event: 'comment:resolve',
            error: 'NOT_FOUND',
            message: 'Comment not found',
            commentId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Comment not found' })
          return
        }
        if (record.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'comment:resolve',
            error: 'FORBIDDEN',
            message: 'Comment does not belong to this whiteboard',
            commentId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Comment does not belong to this whiteboard',
          })
          return
        }

        const updated = await resolveComment(commentId, resolved, userId)
        socket.broadcast.emit('comment:resolved', {
          commentId,
          resolved,
          resolvedBy: updated.resolvedBy,
          resolvedAt: updated.resolvedAt,
          updatedBy: userId,
        })
        cb?.({ ok: true, entity: updated })
      } catch (error) {
        console.error('Failed to resolve comment:', error)
        const message = clientErrorMessage(error, 'Failed to resolve comment')
        socket.emit('error', {
          event: 'comment:resolve',
          error: 'VALIDATION_ERROR',
          message,
        })
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )

  // Comment deletion — author OR project ADMIN+ (moderation)
  socket.on(
    'comment:delete',
    async (data: { commentId: string }, cb?: (res: AckResult) => void) => {
      if (isSessionExpired(socket)) {
        socket.emit(SESSION_EXPIRED_EVENT)
        socket.disconnect(true)
        cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
        return
      }
      if (
        await denyIfInsufficientPermission(
          socket,
          whiteboardId,
          'comment:delete',
          'VIEWER',
        )
      ) {
        cb?.({
          ok: false,
          code: 'FORBIDDEN',
          message: 'Insufficient permission',
        })
        return
      }

      try {
        const { commentId } = z
          .object({ commentId: z.string().uuid() })
          .parse(data)

        const record = await findCommentById(commentId)
        if (!record) {
          socket.emit('error', {
            event: 'comment:delete',
            error: 'NOT_FOUND',
            message: 'Comment not found',
            commentId,
          })
          cb?.({ ok: false, code: 'NOT_FOUND', message: 'Comment not found' })
          return
        }
        if (record.whiteboardId !== whiteboardId) {
          socket.emit('error', {
            event: 'comment:delete',
            error: 'FORBIDDEN',
            message: 'Comment does not belong to this whiteboard',
            commentId,
          })
          cb?.({
            ok: false,
            code: 'FORBIDDEN',
            message: 'Comment does not belong to this whiteboard',
          })
          return
        }

        // Author OR project ADMIN+ may delete (moderation).
        if (record.authorId !== userId) {
          const projectId = await getWhiteboardProjectId(whiteboardId)
          const role = projectId
            ? await findEffectiveRole(userId, projectId)
            : null
          if (!hasMinimumRole(role, 'ADMIN')) {
            const message =
              'Only the author or an admin may delete this comment'
            socket.emit('error', {
              event: 'comment:delete',
              error: 'FORBIDDEN',
              message,
              commentId,
            })
            cb?.({ ok: false, code: 'FORBIDDEN', message })
            return
          }
        }

        await deleteComment(commentId)
        socket.broadcast.emit('comment:deleted', {
          commentId,
          deletedBy: userId,
        })
        cb?.({ ok: true, entity: { id: commentId } })
      } catch (error) {
        console.error('Failed to delete comment:', error)
        const message = 'Failed to delete comment'
        socket.emit('error', {
          event: 'comment:delete',
          error: 'DELETE_FAILED',
          message,
          commentId: (data as { commentId?: string } | null)?.commentId,
        })
        cb?.({ ok: false, code: 'INTERNAL_ERROR', message })
        return
      }
      await safeUpdateSessionActivity(socket.id)
    },
  )
}

/**
 * Emit event to all users in a whiteboard namespace
 * @param whiteboardId - Whiteboard UUID
 * @param event - Event name
 * @param data - Event data
 */
export function emitToWhiteboard(
  whiteboardId: string,
  event: string,
  data: any,
): void {
  const ioInstance = getIO()
  if (!ioInstance) {
    console.error('Socket.IO server not initialized')
    return
  }

  const namespace = ioInstance.of(`/whiteboard/${whiteboardId}`)
  namespace.emit(event, data)
}

/**
 * Emit event to all users in a whiteboard except sender
 * @param whiteboardId - Whiteboard UUID
 * @param socketId - Sender socket ID to exclude
 * @param event - Event name
 * @param data - Event data
 */
export function broadcastToWhiteboard(
  whiteboardId: string,
  socketId: string,
  event: string,
  data: any,
): void {
  const ioInstance = getIO()
  if (!ioInstance) {
    console.error('Socket.IO server not initialized')
    return
  }

  const namespace = ioInstance.of(`/whiteboard/${whiteboardId}`)
  namespace.sockets.forEach((socket) => {
    if (socket.id !== socketId) {
      socket.emit(event, data)
    }
  })
}
