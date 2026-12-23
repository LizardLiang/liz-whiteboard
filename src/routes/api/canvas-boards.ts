// src/routes/api/canvas-boards.ts
// Server-to-server endpoint: canvas board lifecycle (create / rename / delete)
// for the MCP backend, which has no session cookie.
//
// WHY THIS ROUTE EXISTS:
//   Canvas board CRUD otherwise lives only in TanStack `createServerFn`
//   handlers behind `requireAuth` — the session-cookie path. The MCP server
//   holds no session cookie, so an agent could add elements to a canvas board
//   but never create one, and a human had to click "new canvas board" first.
//
// WHY HTTP AND NOT A SOCKET NAMESPACE:
//   Element writes ride Socket.IO so co-viewing clients re-render without a
//   reload. Board *creation* has no co-viewing client: the navigator reads the
//   board list on load, not through a subscription. A namespace whose only job
//   is board lifecycle would broadcast into an empty room and add a third
//   handshake to keep in sync — exactly the drift src/lib/socket-handshake.ts
//   warns about.
//
// SECURITY MODEL:
//   - Auth: `Authorization: Bearer <collab-audience JWT>`, validated by
//     `validateCollabToken` — the SAME verifier `authenticateSocketHandshake`
//     calls, so the socket and HTTP paths cannot drift.
//   - The credential is the one /api/collab-token mints. The MCP server's own
//     access token (aud = the MCP resource URI) is deliberately NOT accepted:
//     forwarding it would re-open the confused-deputy hole that endpoint exists
//     to close.
//   - The acting user is the JWT `sub`. Never a body field.
//   - Authorization: `requireServerFnRole(sub, projectId, 'EDITOR')`, the same
//     guard and the same role model the session-cookie server functions use.
//   - Rate limit: 120/60s per JWT subject (the real per-actor budget);
//     600/60s per IP for failed credentials only. See
//     src/lib/api-route-helpers.ts.
//
// KNOWN WIDENING (flagged for security review): a collab-audience JWT used to
// mean "may join a collaboration namespace". It now also means "may create or
// delete a canvas board". No new credential was introduced, but the blast
// radius of that audience grew.
//
// NOTE ON 404 vs 403: an unknown board id and a board the caller cannot reach
// answer the same 403 (SEC-ERR-03), so a holder of a valid collab JWT cannot probe
// which ids exist.

import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import {
  authenticateCollabRequest,
  createRouteRateLimits,
  forbiddenResponse,
  formatZodIssue,
  jsonError,
  jsonOk,
  readCollabJsonBody,
} from '@/lib/api-route-helpers'

// Rate limiting: 120/60s per JWT subject; 600/60s per IP for failed credentials only (see
// src/lib/api-route-helpers.ts). In-process; reset on restart.
const limits = createRouteRateLimits()

/** Counts one failed credential against an address. Exported for unit testing. */
export const checkIpRateLimit = limits.checkIp

/** The per-actor budget, keyed on the JWT subject. Exported for unit testing. */
export const checkUserRateLimit = limits.checkUser

/** Clears both in-process rate-limit maps. For tests only. */
export const _resetIpRateLimitForTests = limits.reset

// ─────────────────────────────────────────────────────────────────────────────
// Request body: a discriminated union on `op`.
//
// The field schemas mirror createCanvasBoardSchema / updateCanvasBoardSchema in
// @/data/schema rather than importing them, because the union needs `op` and
// `canvasBoardId` alongside them. The data layer re-parses with the real
// schemas before writing, so these are a fail-fast front door, not the
// authority.
// ─────────────────────────────────────────────────────────────────────────────

const nameSchema = z.string().min(1).max(255)

const bodySchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('create'),
    name: nameSchema,
    projectId: z.string().uuid(),
    folderId: z.string().uuid().nullable().optional(),
  }),
  z.object({
    op: z.literal('update'),
    canvasBoardId: z.string().uuid(),
    name: nameSchema.optional(),
    folderId: z.string().uuid().nullable().optional(),
  }),
  z.object({
    op: z.literal('delete'),
    canvasBoardId: z.string().uuid(),
  }),
])

/**
 * Handle one canvas-board lifecycle request.
 *
 * Exported so the unit tests exercise the real code path rather than a copy of
 * it. `server.handlers.POST` below is a one-line delegation.
 */
export async function handleCanvasBoardRequest(
  request: Request,
): Promise<Response> {
  const auth = await authenticateCollabRequest(request, limits)
  if ('response' in auth) return auth.response
  const userId = auth.userId

  const read = await readCollabJsonBody(request)
  if ('response' in read) return read.response
  const rawBody = read.body
  const parsed = bodySchema.safeParse(rawBody)
  if (!parsed.success) {
    return jsonError('invalid_request', formatZodIssue(parsed.error), 400)
  }
  const body = parsed.data

  // ── Resolve the project the operation targets ──────────────────────────────
  const { getCanvasBoardProjectId } = await import('@/data/resolve-project')

  let projectId: string
  if (body.op === 'create') {
    projectId = body.projectId
  } else {
    const resolved = await getCanvasBoardProjectId(body.canvasBoardId)
    if (!resolved) return forbiddenResponse()
    projectId = resolved
  }

  // ── EDITOR+ gate ───────────────────────────────────────────────────────────
  const { requireServerFnRole } = await import('@/lib/auth/require-role')
  try {
    await requireServerFnRole(userId, projectId, 'EDITOR')
  } catch {
    return forbiddenResponse()
  }

  // ── Folder ownership ───────────────────────────────────────────────────────
  // A folder id in the body must belong to the project being written to; the
  // role gate above only covered that project. Same response as a role denial.
  if (body.op === 'create' || body.op === 'update') {
    const { assertFolderInProject } = await import('@/lib/auth/require-role')
    try {
      await assertFolderInProject(body.folderId, projectId)
    } catch {
      return jsonError(
        'FORBIDDEN',
        'You do not have access to perform this action.',
        403,
      )
    }
  }

  // ── Perform ────────────────────────────────────────────────────────────────
  const { createCanvasBoard, deleteCanvasBoard, updateCanvasBoard } =
    await import('@/data/canvas-board')
  try {
    if (body.op === 'create') {
      const board = await createCanvasBoard({
        name: body.name,
        projectId: body.projectId,
        folderId: body.folderId ?? null,
      })
      return jsonOk({ board })
    }
    if (body.op === 'update') {
      const board = await updateCanvasBoard(body.canvasBoardId, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.folderId !== undefined ? { folderId: body.folderId } : {}),
      })
      return jsonOk({ board })
    }
    const board = await deleteCanvasBoard(body.canvasBoardId)
    return jsonOk({ board })
  } catch (error) {
    const { FolderNotFoundError } = await import('@/data/folder-placement')
    if (error instanceof FolderNotFoundError) {
      return jsonError('invalid_request', error.message, 400)
    }
    // The data layer wraps driver errors in its own message; log it server-side
    // and return a generic failure so no SQL detail reaches the caller.
    console.error('[canvas-boards] operation failed', error)
    return jsonError('server_error', 'The canvas board operation failed.', 500)
  }
}

export const Route = createFileRoute('/api/canvas-boards')({
  server: {
    handlers: {
      POST: async ({ request }) => handleCanvasBoardRequest(request),
    },
  },
})
