// src/routes/api/table-references.ts
// Server-to-server endpoint: cross-file table reference lifecycle
// (create / re-target / delete / list) for the MCP backend, which has no
// session cookie. LizMeter #83.
//
// WHY THIS ROUTE EXISTS:
//   Reference CRUD otherwise lives only in TanStack `createServerFn` handlers
//   behind `requireAuth` — the session-cookie path. The MCP server holds no
//   session cookie, so an agent could see a board's references but never make
//   one.
//
// WHY A ROUTE OF ITS OWN:
//   Mirrors /api/canvas-boards rather than joining a shared lifecycle route:
//   the request shape is its own (a reference is addressed by the board it
//   lives on plus the source it points at, not by a single entity id), and a
//   `list` op has no analogue in the lifecycle entities.
//
// SECURITY MODEL — identical to /api/canvas-boards:
//   - Auth: `Authorization: Bearer <collab-audience JWT>`, the same credential
//     /api/collab-token mints and the same verifier the socket handshake uses.
//     The MCP server's own access token is deliberately NOT accepted.
//   - The acting user is the JWT `sub`. Never a body field.
//   - Authorization: `requireServerFnRole(sub, projectId, 'EDITOR')` for the
//     writes, VIEWER for `list` — the same role model the session path uses.
//   - Rate limit: 600/60s per IP pre-auth (flood guard) plus 120/60s per JWT
//     subject post-auth (the real per-actor budget). See
//     src/lib/api-route-helpers.ts for why one per-IP bucket is wrong here.
//
// SAME-PROJECT SCOPE: enforced in the data layer, not here. The role check
// below only proves the caller may write to the board they named; it says
// nothing about the board they point AT. `createTableReference` re-checks that
// both live in one project and rejects otherwise.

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
import { ALREADY_EXISTS, AlreadyExistsError } from '@/data/already-exists'

// Rate limiting: 600/60s per IP before auth, 120/60s per JWT subject after (see
// src/lib/api-route-helpers.ts). In-process; reset on restart.
const limits = createRouteRateLimits()

/** Pre-auth flood guard. Exported for unit testing. */
export const checkIpRateLimit = limits.checkIp

/** The per-actor budget, keyed on the JWT subject. Exported for unit testing. */
export const checkUserRateLimit = limits.checkUser

/** Clears both in-process rate-limit maps. For tests only. */
export const _resetIpRateLimitForTests = limits.reset
const bodySchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('create'),
    id: z.string().uuid().optional(),
    whiteboardId: z.string().uuid(),
    sourceWhiteboardId: z.string().uuid(),
    sourceTableId: z.string().uuid(),
    sourceColumnIds: z.array(z.string().uuid()).min(1).max(100),
    positionX: z.number().finite().optional(),
    positionY: z.number().finite().optional(),
  }),
  z.object({
    op: z.literal('update'),
    tableId: z.string().uuid(),
    sourceWhiteboardId: z.string().uuid().optional(),
    sourceTableId: z.string().uuid().optional(),
    sourceColumnIds: z.array(z.string().uuid()).max(100).optional(),
  }),
  z.object({
    op: z.literal('delete'),
    tableId: z.string().uuid(),
  }),
  z.object({
    op: z.literal('list'),
    whiteboardId: z.string().uuid(),
  }),
])

/**
 * Handle one table-reference request.
 *
 * Exported so the unit tests exercise the real code path rather than a copy.
 */
export async function handleTableReferenceRequest(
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

  // Resolve the project the operation targets. `create` and `list` name the
  // board directly; `update` and `delete` name the reference row, which is a
  // DiagramTable row, so the table resolver finds its project.
  const { getTableProjectId, getWhiteboardProjectId } =
    await import('@/data/resolve-project')
  let projectId: string
  if (body.op === 'create' || body.op === 'list') {
    const resolved = await getWhiteboardProjectId(body.whiteboardId)
    if (!resolved) return forbiddenResponse()
    projectId = resolved
  } else {
    const resolved = await getTableProjectId(body.tableId)
    if (!resolved) return forbiddenResponse()
    projectId = resolved
  }

  const { requireServerFnRole } = await import('@/lib/auth/require-role')
  try {
    await requireServerFnRole(
      userId,
      projectId,
      body.op === 'list' ? 'VIEWER' : 'EDITOR',
    )
  } catch {
    return forbiddenResponse()
  }

  const {
    createTableReference,
    deleteTableReference,
    resolveTableReferences,
    updateTableReference,
  } = await import('@/data/table-reference')
  const { userContext } = await import('@/lib/schema-changelog')
  const { getTableWhiteboardId } = await import('@/data/resolve-project')

  try {
    if (body.op === 'create') {
      const reference = await createTableReference(
        {
          id: body.id,
          whiteboardId: body.whiteboardId,
          sourceWhiteboardId: body.sourceWhiteboardId,
          sourceTableId: body.sourceTableId,
          sourceColumnIds: body.sourceColumnIds,
          positionX: body.positionX,
          positionY: body.positionY,
        },
        userContext(body.whiteboardId, userId, { viaAgent: true }),
      )
      return jsonOk({ reference })
    }
    if (body.op === 'update') {
      const whiteboardId = await getTableWhiteboardId(body.tableId)
      if (!whiteboardId) {
        return jsonError('NOT_FOUND', 'Table reference not found.', 404)
      }
      const result = await updateTableReference(
        body.tableId,
        {
          ...(body.sourceWhiteboardId !== undefined
            ? { sourceWhiteboardId: body.sourceWhiteboardId }
            : {}),
          ...(body.sourceTableId !== undefined
            ? { sourceTableId: body.sourceTableId }
            : {}),
          ...(body.sourceColumnIds !== undefined
            ? { sourceColumnIds: body.sourceColumnIds }
            : {}),
        },
        userContext(whiteboardId, userId, { viaAgent: true }),
      )
      return jsonOk({
        reference: result.reference,
        deletedRelationships: result.deletedRelationships,
      })
    }
    if (body.op === 'delete') {
      const whiteboardId = await getTableWhiteboardId(body.tableId)
      if (!whiteboardId) {
        return jsonError('NOT_FOUND', 'Table reference not found.', 404)
      }
      const reference = await deleteTableReference(
        body.tableId,
        userContext(whiteboardId, userId, { viaAgent: true }),
      )
      return jsonOk({ reference })
    }
    const references = await resolveTableReferences(body.whiteboardId)
    return jsonOk({ references })
  } catch (error) {
    // A validation failure from the data layer (cross-project source, a column
    // that belongs to another table, a row that is not a reference) is the
    // caller's mistake, and its message is written for them — pass it through
    // as a 400. Anything else is logged and generalised.
    const message = error instanceof Error ? error.message : ''
    // A create naming an id a table on THIS whiteboard already has: refused,
    // nothing changed. An id held on another whiteboard falls through to the
    // generic failure below (src/data/already-exists.ts decides which).
    if (error instanceof AlreadyExistsError) {
      return jsonError(ALREADY_EXISTS, message, 409)
    }
    if (isCallerError(message)) {
      return jsonError('invalid_request', message, 400)
    }
    console.error('[table-references] operation failed', error)
    return jsonError(
      'server_error',
      'The table reference operation failed.',
      500,
    )
  }
}

/**
 * True for the data layer's own validation messages, which are safe and useful
 * to return. Matched by their distinctive phrasing rather than an error class,
 * because the data layer throws plain Errors.
 */
function isCallerError(message: string): boolean {
  return [
    'same project',
    'same whiteboard it lives on',
    'does not belong',
    'not a table reference',
    'not found',
    'at least one column',
  ].some((fragment) => message.includes(fragment))
}

export const Route = createFileRoute('/api/table-references')({
  server: {
    handlers: {
      POST: async ({ request }) => handleTableReferenceRequest(request),
    },
  },
})
