// src/lib/canvas-board/handlers.ts
// Socket.IO handlers for canvas element mutations (tactical plan Wave 4,
// step 14) and the canvas namespace they live on.
//
// Mirrors the shape/connector block in src/routes/api/collaboration.ts
// structure-for-structure, because that is what the plan asks for and because
// a reviewer should be able to read the two side by side:
//
//   session-expiry check -> role check -> ownership lookup -> Zod parse
//   -> data-layer call -> socket.broadcast.emit -> cb?.()
//
// Two things are deliberately DIFFERENT from that block, both forced:
//
//  1. Authorisation goes through `requireCanvasBoardRole`, not `requireRole`.
//     A canvas board is a separate table, so resolving its project through
//     `getWhiteboardProjectId` returns null and every event would be denied as
//     not-found. Same checks, different resolver.
//  2. No `CollaborationSession` row and no presence. That table foreign-keys
//     `Whiteboard`, and presence/cursors are out of scope per plan E2.
//
// Unlike the shape handlers, `registerCanvasElementHandlers` is EXPORTED, so
// its tests drive the real function instead of a reimplementation of it.

import { z } from 'zod'
import { groupRefitPayload, noteCanvasBoardWrite } from './group-refit'
import type { Server as SocketIOServer } from 'socket.io'
import type { PresetId } from '@/lib/canvas-engine/colour-ramps'
import { ALREADY_EXISTS, AlreadyExistsError } from '@/data/already-exists'
import { clientErrorMessage } from '@/lib/client-error'
import {
  canvasBoardSettingsPatchSchema,
  canvasTableSchema,
  createCanvasElementSchema,
  tableLayoutExpectSchema,
  tableOpExpectSchema,
  tableOpSchema,
  updateCanvasElementSchema,
} from '@/data/schema'
import {
  TableOpError,
  applyTableOp,
  normalizeTable,
  tableMatchesExpect,
  tableMatchesLayout,
  tableOpShift,
  tableSize,
} from '@/lib/canvas-engine/table'
import { PRESET_RAMPS } from '@/lib/canvas-engine/colour-ramps'
import { updateCanvasBoardSettings } from '@/data/canvas-board'
import {
  CANVAS_NAMESPACE_RE,
  guardSocketHandlers,
  safeConnectionHandler,
} from '@/lib/socket-safe'
import { admitUserConnection, refuseConnection } from '@/lib/socket-rate-limit'
import {
  RevisionMismatchError,
  createCanvasElement,
  deleteCanvasElement,
  findCanvasElementById,
  nextCanvasZIndex,
  updateCanvasElement,
} from '@/data/canvas-element'
import {
  authenticateSocketHandshake,
  isSocketSessionExpired,
} from '@/lib/auth/socket-handshake'
import { trackSocket } from '@/lib/auth/socket-registry'
import { requireCanvasBoardRole } from '@/lib/auth/require-role'

/**
 * Ack payload for canvas mutations. Structurally the same union
 * `collaboration.ts` uses for every other entity — declared here rather than
 * imported so this library module does not depend on a route module.
 */
export type CanvasAckResult =
  | { ok: true; entity: unknown; inverse?: unknown }
  | {
      ok: false
      code:
        | 'VALIDATION_ERROR'
        // `element:create` named an id an element of THIS board already has.
        | 'ALREADY_EXISTS'
        | 'NOT_FOUND'
        | 'FORBIDDEN'
        | 'SESSION_EXPIRED'
        | 'INTERNAL_ERROR'
        // The target was written or deleted since the caller's
        // `expectedRevision` was read — undo's contested-target refusal
        // (board-undo tactical plan, Wave 1, step 4). Distinct from
        // VALIDATION_ERROR: the payload was well-formed, the row just moved.
        | 'REVISION_MISMATCH'
      message: string
    }

/** The minimum socket surface these handlers use. */
export interface CanvasSocket {
  data: Record<string, unknown>
  on: (event: string, handler: (...args: Array<any>) => void) => void
  emit: (event: string, payload: unknown) => void
  broadcast: { emit: (event: string, payload: unknown) => void }
  disconnect: (close?: boolean) => void
}

type Ack = ((res: CanvasAckResult) => void) | undefined

/**
 * Record a successful write for the board's group refit (`group-refit.ts`).
 *
 * A forward write schedules a refit once the board's writes settle. Each
 * grown frame goes to EVERY client, the writer included: a writer that did
 * not fit the frame itself learns the new frame and its revision here.
 *
 * An undo or redo write (one carrying a revision guard, a restore revision or
 * an expected table state) schedules nothing: it restores a recorded state
 * whose frames were fitted when it was recorded. It still moves a scheduled
 * refit back, so no refit runs between the writes of one undo entry.
 */
function noteWrite(
  socket: CanvasSocket,
  boardId: string,
  userId: string,
  forward: boolean,
): void {
  noteCanvasBoardWrite(
    boardId,
    forward
      ? (written) => {
          for (const record of written) {
            const payload = groupRefitPayload(record, userId)
            socket.emit('element:updated', payload)
            socket.broadcast.emit('element:updated', payload)
          }
        }
      : undefined,
  )
}

/** How often a table op re-reads and re-applies after losing a write race. */
const TABLE_OP_ATTEMPTS = 4

/**
 * True when the caller was rejected and the handler must return immediately.
 *
 * Both gates live in one function so no event can register with only one of
 * them: an expired session must not mutate, and neither must a VIEWER.
 * `minRole` is EDITOR, exactly as every shape mutation uses.
 */
async function denyMutation(
  socket: CanvasSocket,
  boardId: string,
  eventName: string,
  cb: Ack,
): Promise<boolean> {
  if (isSocketSessionExpired(socket)) {
    socket.emit('session_expired', {})
    socket.disconnect(true)
    cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
    return true
  }
  if (
    await requireCanvasBoardRole(
      socket as unknown as {
        data: { userId: string }
        emit: (e: string, p: any) => void
      },
      boardId,
      eventName,
      'EDITOR',
    )
  ) {
    cb?.({ ok: false, code: 'FORBIDDEN', message: 'Insufficient permission' })
    return true
  }
  return false
}

/**
 * The single refusal used for both "no such element" and "element belongs to
 * another board".
 *
 * One response for both is deliberate. Distinct codes would let any editor on
 * any board probe an id and learn whether it exists somewhere else — an
 * element-existence oracle across every board in the instance. `shape:delete`
 * does return distinct codes; this is stricter than its precedent on purpose,
 * and the client needs no distinction (the hook branches only on `res.ok`).
 */
const ELEMENT_REFUSED = 'Canvas element not found on this board'

/**
 * Load an element and prove it belongs to THIS board (IDOR guard).
 *
 * The role check authorises the caller for `boardId` and nothing more.
 * Without this, an editor on board A could pass an element id from board B
 * and have the mutation authorised against the wrong board — the same guard
 * `shape:update` and `shape:delete` carry (FR-037).
 */
async function loadOwnedElement(
  socket: CanvasSocket,
  boardId: string,
  elementId: string,
  eventName: string,
  cb: Ack,
) {
  const record = await findCanvasElementById(elementId)
  if (!record || record.boardId !== boardId) {
    socket.emit('error', {
      event: eventName,
      error: 'NOT_FOUND',
      message: ELEMENT_REFUSED,
      elementId,
    })
    cb?.({ ok: false, code: 'NOT_FOUND', message: ELEMENT_REFUSED })
    return null
  }
  return record
}

const KIND_COLOUR_PRESET: Partial<Record<string, PresetId>> = {
  rectangle: 'blue',
  ellipse: 'green',
  diamond: 'violet',
  triangle: 'orange',
}

/**
 * The style every create is persisted with, with or without a client `id`. A
 * shape that arrives with no `style.fill` (an MCP agent that named no colour;
 * the browser always sends one) gets its kind's preset as fill, and as stroke
 * when the stroke is also missing, so agent-drawn shapes are told apart
 * instead of all painting slate. Every other payload keeps its own style
 * untouched — undo and paste send the stored style, which carries its `fill`.
 */
function withKindColour(payload: Record<string, unknown>): unknown {
  const preset =
    typeof payload.kind === 'string'
      ? KIND_COLOUR_PRESET[payload.kind]
      : undefined
  if (!preset) return payload.style
  const style = payload.style
  if (style !== undefined && style !== null && !isPlainObject(style)) {
    return style
  }
  const given = style ?? {}
  if (given.fill !== undefined && given.fill !== null) return style
  const value = PRESET_RAMPS[preset].value
  return {
    ...given,
    fill: value,
    ...(given.stroke === undefined || given.stroke === null
      ? { stroke: value }
      : {}),
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Register `element:create` / `element:update` / `element:delete` on a canvas
 * socket. Broadcasts `element:created` / `element:updated` / `element:deleted`
 * to every OTHER client on the board — the per-entity CRUD vocabulary the rest
 * of this app already speaks.
 */
export function registerCanvasElementHandlers(
  socket: CanvasSocket,
  boardId: string,
  userId: string,
): void {
  socket.on('element:create', async (data: unknown, cb: Ack) => {
    if (await denyMutation(socket, boardId, 'element:create', cb)) return

    try {
      // `boardId` comes from the SERVER and is spread last, so a payload
      // naming a different board cannot redirect the write. The role check
      // authorised this board and only this board.
      //
      // `zIndex` is USUALLY server-computed too — the client's own z-index is
      // stale the moment a collaborator adds anything, so two clients drawing
      // at once would both claim the same top slot if the client's value were
      // trusted. `MAX(zIndex) + 1` in SQL is correct regardless of what either
      // client has seen.
      //
      // The exception is an explicit id, which arrives from undo's restore
      // path for a deleted element and from MCP idempotent creates:
      // `data.id`, when present, flows straight through
      // `createCanvasElementSchema` (which validates it like any other field)
      // and through the SAME `denyMutation` gate above — no privileged,
      // undo-only write path exists here or anywhere else. A restore MUST
      // also honour the ORIGINAL `zIndex` it carries, or "Canvas Undo Restores
      // Deleted Elements Faithfully" (which names stacking order explicitly)
      // is violated: the element would resurrect on top of the board instead
      // of back where it was.
      //
      // The zIndex/minRevision trust below applies to both id sources.
      // Gating the exception on `id` being present (rather than a separate
      // "isRestore" flag) grants no new capability to an ordinary create: any
      // editor can already set an element's zIndex to anything within
      // `canvasZIndexSchema`'s bounds via `element:update` immediately after
      // creating it, so trusting a client-supplied zIndex ONLY on the
      // create-with-id path does not open a second, wider channel to the
      // same value — it only lets a restore land in the right place in one
      // write instead of two.
      const payload = data as Record<string, unknown>
      const hasExplicitId = typeof payload.id === 'string'
      const hasNumericZIndex = typeof payload.zIndex === 'number'
      const zIndex =
        hasExplicitId && hasNumericZIndex
          ? (payload.zIndex as number)
          : await nextCanvasZIndex(boardId)
      // Same id-gated trust as `zIndex` immediately above (undo restore and
      // MCP creates), for the same reason: `minRevision` seeds the restored
      // row's revision ABOVE the deleted row's last one, closing an ABA hole
      // where a stale undo/redo entry could otherwise match a freshly-restored
      // row's revision by coincidence (Hermes review, W-C). Gated on `id`
      // being present, not a separate flag — an ordinary create spreads
      // `payload` first and this key overrides whatever it sent, so a client
      // cannot set it without ALSO supplying an id.
      const hasNumericMinRevision = typeof payload.minRevision === 'number'
      const minRevision =
        hasExplicitId && hasNumericMinRevision
          ? (payload.minRevision as number)
          : undefined
      const validated = createCanvasElementSchema.parse({
        ...payload,
        style: withKindColour(payload),
        boardId,
        zIndex,
        minRevision,
      })
      // A table's size is derived from its rows and columns, never trusted
      // from the client: it must agree with the grid the ops will change.
      const element = await createCanvasElement(
        validated.props.kind === 'table'
          ? { ...validated, ...tableSize(validated.props.table) }
          : validated,
      )
      socket.broadcast.emit('element:created', {
        ...element,
        createdBy: userId,
      })
      cb?.({ ok: true, entity: element })
      // An undo/redo restore carries `minRevision`.
      noteWrite(socket, boardId, userId, minRevision === undefined)
    } catch (error) {
      const message = clientErrorMessage(
        error,
        'Failed to create canvas element',
      )
      console.error('Failed to create canvas element:', error)
      // An id an element of this board already has is ALREADY_EXISTS; an id
      // held on another board is the generic failure (already-exists.ts).
      const code =
        error instanceof AlreadyExistsError
          ? ALREADY_EXISTS
          : 'VALIDATION_ERROR'
      socket.emit('error', { event: 'element:create', error: code, message })
      cb?.({ ok: false, code, message })
    }
  })

  socket.on(
    'element:update',
    async (data: { elementId?: string; [key: string]: unknown }, cb: Ack) => {
      if (await denyMutation(socket, boardId, 'element:update', cb)) return

      const parsedId = z
        .object({
          elementId: z.string().uuid(),
          // Undo's conditional-write guard (board-undo tactical plan, Wave
          // 1, step 4). Absent for an ordinary forward edit, which keeps
          // last-write-wins.
          expectedRevision: z.number().int().nonnegative().optional(),
        })
        .safeParse(data)
      if (!parsedId.success) {
        const message = 'Invalid element:update payload'
        socket.emit('error', {
          event: 'element:update',
          error: 'VALIDATION_ERROR',
          message,
        })
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
        return
      }
      const { elementId, expectedRevision } = parsedId.data

      try {
        const existing = await loadOwnedElement(
          socket,
          boardId,
          elementId,
          'element:update',
          cb,
        )
        if (!existing) return

        const {
          elementId: _ignoredId,
          expectedRevision: _ignoredExpectedRevision,
          ...updateData
        } = data
        const validated = updateCanvasElementSchema.parse(updateData)
        // A table's grid changes through `element:table-op` only.
        if (existing.kind === 'table' && validated.props !== undefined) {
          const message = 'A table changes through element:table-op only'
          socket.emit('error', {
            event: 'element:update',
            error: 'VALIDATION_ERROR',
            message,
          })
          cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
          return
        }
        // A table's size follows from its grid (`tableSize`); a stored width
        // or height that disagrees with it would desync the frame from the
        // cells, so a size in the payload is dropped.
        if (existing.kind === 'table') {
          delete validated.width
          delete validated.height
        }
        const updated = await updateCanvasElement(
          elementId,
          validated,
          expectedRevision,
        )
        // Carries `updatedAt`/`revision` for the same reason the shape
        // broadcast carries `updatedAt`: every peer holds a fresh token for
        // the row it just re-rendered, and `revision` is the token undo
        // compares.
        socket.broadcast.emit('element:updated', {
          elementId,
          ...validated,
          updatedAt: updated.updatedAt,
          revision: updated.revision,
          updatedBy: userId,
        })
        cb?.({ ok: true, entity: updated })
        noteWrite(socket, boardId, userId, expectedRevision === undefined)
      } catch (error) {
        if (error instanceof RevisionMismatchError) {
          cb?.({ ok: false, code: error.code, message: error.message })
          return
        }
        const message = clientErrorMessage(
          error,
          'Failed to update canvas element',
        )
        console.error('Failed to update canvas element:', error)
        socket.emit('error', {
          event: 'element:update',
          error: 'UPDATE_FAILED',
          message,
        })
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
      }
    },
  )

  // One table op, applied to the LATEST stored table (not to a copy the
  // client holds), so two people editing different cells both keep their text.
  // The write is conditional on the revision just read; a lost race re-reads
  // and re-applies, so an op never overwrites a change it did not see.
  socket.on('element:table-op', async (data: unknown, cb: Ack) => {
    if (await denyMutation(socket, boardId, 'element:table-op', cb)) return

    const parsed = z
      .object({
        elementId: z.string().uuid(),
        op: tableOpSchema,
        // Undo's contested check: the op applies only while these cells hold
        // the text the undone (or redone) edit left in them.
        expect: tableOpExpectSchema.optional(),
        // The same for sizes, the header flag and an inserted row or column.
        expectLayout: tableLayoutExpectSchema.optional(),
      })
      .safeParse(data)
    if (!parsed.success) {
      const message = 'Invalid element:table-op payload'
      socket.emit('error', {
        event: 'element:table-op',
        error: 'VALIDATION_ERROR',
        message,
      })
      cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
      return
    }
    const { elementId, op, expect, expectLayout } = parsed.data

    try {
      for (let attempt = 0; attempt < TABLE_OP_ATTEMPTS; attempt += 1) {
        const existing = await loadOwnedElement(
          socket,
          boardId,
          elementId,
          'element:table-op',
          cb,
        )
        if (!existing) return
        if (existing.kind !== 'table' || existing.props.kind !== 'table') {
          const message = 'Table ops apply to table elements only'
          socket.emit('error', {
            event: 'element:table-op',
            error: 'VALIDATION_ERROR',
            message,
          })
          cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
          return
        }

        const stored = normalizeTable(existing.props.table)
        if (expect && !tableMatchesExpect(stored, expect)) {
          const message = 'The table changed since that edit'
          cb?.({ ok: false, code: 'REVISION_MISMATCH', message })
          return
        }
        if (expectLayout && !tableMatchesLayout(stored, expectLayout)) {
          const message = 'The table changed since that edit'
          cb?.({ ok: false, code: 'REVISION_MISMATCH', message })
          return
        }
        const { table, inverse } = applyTableOp(stored, op)
        const props = {
          kind: 'table' as const,
          table: canvasTableSchema.parse(table),
        }
        const size = tableSize(table)
        const shift = tableOpShift(stored, table, op)
        const moved =
          shift.dx !== 0 || shift.dy !== 0
            ? {
                positionX: existing.positionX + shift.dx,
                positionY: existing.positionY + shift.dy,
              }
            : {}
        let updated
        try {
          updated = await updateCanvasElement(
            elementId,
            { props, width: size.width, height: size.height, ...moved },
            existing.revision,
          )
        } catch (error) {
          if (error instanceof RevisionMismatchError) continue
          throw error
        }
        // The op itself travels, not the table: a peer applies it to its own
        // confirmed table. `revision` lets the peer detect a gap and resync.
        const applied = {
          revision: updated.revision,
          width: updated.width,
          height: updated.height,
          positionX: updated.positionX,
          positionY: updated.positionY,
          updatedAt: updated.updatedAt,
        }
        socket.broadcast.emit('element:table-op-applied', {
          elementId,
          op,
          ...applied,
          updatedBy: userId,
        })
        // The issuer applies its own op, so the ack stays small too.
        cb?.({ ok: true, entity: { id: elementId, ...applied }, inverse })
        // Undo and redo send the cells or layout they expect.
        noteWrite(socket, boardId, userId, !expect && !expectLayout)
        return
      }
      const message = 'The table is changing too fast; try again'
      cb?.({ ok: false, code: 'REVISION_MISMATCH', message })
    } catch (error) {
      if (error instanceof TableOpError) {
        cb?.({ ok: false, code: 'VALIDATION_ERROR', message: error.message })
        return
      }
      const message = clientErrorMessage(error, 'Failed to update table')
      console.error('Failed to apply table op:', error)
      socket.emit('error', {
        event: 'element:table-op',
        error: 'UPDATE_FAILED',
        message,
      })
      cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
    }
  })

  // A client that missed a table op (a revision gap, or an op its table could
  // not take) asks for the whole element once. Viewers may ask: it is a read.
  socket.on('element:sync', async (data: unknown, cb: Ack) => {
    if (isSocketSessionExpired(socket)) {
      socket.emit('session_expired', {})
      socket.disconnect(true)
      cb?.({ ok: false, code: 'SESSION_EXPIRED', message: 'Session expired' })
      return
    }
    const parsed = z.object({ elementId: z.string().uuid() }).safeParse(data)
    if (!parsed.success) {
      cb?.({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: 'Invalid element:sync payload',
      })
      return
    }
    try {
      const existing = await loadOwnedElement(
        socket,
        boardId,
        parsed.data.elementId,
        'element:sync',
        cb,
      )
      if (!existing) return
      cb?.({ ok: true, entity: existing })
    } catch (error) {
      console.error('Failed to sync element:', error)
      cb?.({
        ok: false,
        code: 'INTERNAL_ERROR',
        message: clientErrorMessage(error, 'Failed to load element'),
      })
    }
  })

  socket.on('element:delete', async (data: unknown, cb: Ack) => {
    if (await denyMutation(socket, boardId, 'element:delete', cb)) return

    const parsed = z
      .object({
        elementId: z.string().uuid(),
        // Undo's conditional-delete guard (board-undo tactical plan, Wave 1,
        // step 4). Absent for an ordinary forward delete.
        expectedRevision: z.number().int().nonnegative().optional(),
      })
      .safeParse(data)
    if (!parsed.success) {
      const message = 'Invalid element:delete payload'
      socket.emit('error', {
        event: 'element:delete',
        error: 'VALIDATION_ERROR',
        message,
      })
      cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
      return
    }
    const { elementId, expectedRevision } = parsed.data

    try {
      const existing = await loadOwnedElement(
        socket,
        boardId,
        elementId,
        'element:delete',
        cb,
      )
      if (!existing) return

      await deleteCanvasElement(elementId, expectedRevision)
      socket.broadcast.emit('element:deleted', {
        elementId,
        // Pre-delete revision — there is no row left to read one from.
        revision: existing.revision,
        deletedBy: userId,
      })
      cb?.({
        ok: true,
        // Pre-delete `updatedAt`/`revision` — there is no row left to read
        // either from.
        entity: {
          elementId,
          updatedAt: existing.updatedAt,
          revision: existing.revision,
        },
      })
      // Removing an element never pushes a member out of a frame.
      noteWrite(socket, boardId, userId, false)
    } catch (error) {
      if (error instanceof RevisionMismatchError) {
        cb?.({ ok: false, code: error.code, message: error.message })
        return
      }
      console.error('Failed to delete canvas element:', error)
      const message = 'Failed to delete canvas element'
      socket.emit('error', {
        event: 'element:delete',
        error: 'DELETE_FAILED',
        message,
        elementId,
      })
      cb?.({ ok: false, code: 'INTERNAL_ERROR', message })
    }
  })
}

/**
 * Register `board:settings-update` on a canvas socket. Persists the partial
 * settings change and broadcasts `board:settings-updated` (the full settings)
 * to every OTHER client on the board.
 */
export function registerCanvasBoardSettingsHandlers(
  socket: CanvasSocket,
  boardId: string,
  userId: string,
): void {
  socket.on('board:settings-update', async (data: unknown, cb: Ack) => {
    if (await denyMutation(socket, boardId, 'board:settings-update', cb)) return

    try {
      // `boardId` comes from the SERVER, never the payload.
      const patch = canvasBoardSettingsPatchSchema.parse(data)
      const board = await updateCanvasBoardSettings(boardId, patch)
      socket.broadcast.emit('board:settings-updated', {
        settings: board.settings,
        updatedBy: userId,
      })
      cb?.({ ok: true, entity: board.settings })
    } catch (error) {
      const message = clientErrorMessage(
        error,
        'Failed to update canvas board settings',
      )
      console.error('Failed to update canvas board settings:', error)
      socket.emit('error', {
        event: 'board:settings-update',
        error: 'VALIDATION_ERROR',
        message,
      })
      cb?.({ ok: false, code: 'VALIDATION_ERROR', message })
    }
  })
}

/**
 * The `/canvas/:boardId` namespace.
 *
 * Separate from `/whiteboard/:id` because the two board kinds resolve their
 * project differently — see the file header. Connection requires VIEWER; every
 * mutation requires EDITOR, so a viewer connects, receives broadcasts, and is
 * refused every write.
 */
export function setupCanvasNamespace(ioServer: SocketIOServer): void {
  const canvasNsp = ioServer.of(CANVAS_NAMESPACE_RE)

  canvasNsp.use(authenticateSocketHandshake)

  canvasNsp.on(
    'connection',
    safeConnectionHandler(async (socket) => {
      guardSocketHandlers(socket)
      const boardId = socket.nsp.name.replace('/canvas/', '')
      const userId = socket.data.userId as string | undefined

      if (!userId) {
        socket.disconnect(true)
        return
      }

      if (!admitUserConnection(socket, userId)) {
        refuseConnection(socket, userId)
        return
      }

      // Authentication is not authorisation: the handshake middleware proved
      // who this is, not that they may see this board.
      if (
        await requireCanvasBoardRole(socket, boardId, 'connection', 'VIEWER')
      ) {
        socket.disconnect(true)
        return
      }

      // No CollaborationSession row and no active-user list: that table
      // foreign-keys Whiteboard, and presence is out of scope (plan E2). The
      // event is still emitted so the client's connection state settles.
      socket.emit('connected', { sessionId: null, activeUsers: [] })

      trackSocket(socket, async () => {
        const denied = await requireCanvasBoardRole(
          { data: { userId }, emit: () => {} },
          boardId,
          'recheck',
          'VIEWER',
        )
        return !denied
      })

      registerCanvasElementHandlers(socket, boardId, userId)
      registerCanvasBoardSettingsHandlers(socket, boardId, userId)
    }),
  )
}
