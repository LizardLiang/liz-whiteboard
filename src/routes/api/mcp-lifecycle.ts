// src/routes/api/mcp-lifecycle.ts
// Server-to-server endpoint: project, folder and ER whiteboard lifecycle
// (create / update / delete) for the MCP backend, which has no session cookie.
//
// WHY THIS ROUTE EXISTS:
//   Project, folder and whiteboard CRUD otherwise lives only in TanStack
//   `createServerFn` handlers behind `requireAuth` — the session-cookie path.
//   The MCP server holds no session cookie, so an agent could add tables to an
//   ER whiteboard but never create one, and could not create the project to put
//   it in. Cold start required a human to click "new project" first. This is the
//   same hole /api/canvas-boards closed for canvas boards, widened to the three
//   entities that were still missing.
//
// WHY ONE ROUTE AND NOT THREE:
//   The three entities share one credential, one rate limiter, one error shape
//   and one authorization model; only the resolver and the required role differ.
//   Three files would be three copies of that boilerplate, and boilerplate
//   copied three times is how a fix lands on one path and not the others.
//   /api/canvas-boards is deliberately NOT folded in here — it ships today and
//   moving a working security-sensitive route is a separate decision.
//
// SECURITY MODEL (identical to /api/canvas-boards):
//   - Auth: `Authorization: Bearer <collab-audience JWT>`, validated by
//     `validateCollabToken` — the SAME verifier `authenticateSocketHandshake`
//     calls, so the socket and HTTP paths cannot drift.
//   - The credential is the one /api/collab-token mints. The MCP server's own
//     access token (aud = the MCP resource URI) is deliberately NOT accepted:
//     forwarding it would re-open the confused-deputy hole that endpoint exists
//     to close.
//   - The acting user is the JWT `sub`. Never a body field. In particular
//     `ownerId` on project creation comes from `sub`; an `ownerId` in the body
//     is ignored, not honoured.
//   - Authorization: `requireServerFnRole(sub, projectId, <role>)`, the same
//     guard and role model the session-cookie server functions use. The role
//     table below mirrors those handlers exactly:
//
//       entity      create           update    delete
//       project     authenticated    ADMIN+    OWNER only
//       folder      EDITOR+          EDITOR+   EDITOR+
//       whiteboard  EDITOR+          EDITOR+   EDITOR+
//
//   - Rate limit: 600/60s per IP pre-auth as a flood guard, 120/60s per
//     JWT subject post-auth as the real per-actor budget. See
//     src/lib/api-route-helpers.ts for why one per-IP bucket is wrong here.
//
// KNOWN WIDENING (flagged for security review): a collab-audience JWT already
// meant "may join a collaboration namespace" and, since the canvas board wave,
// "may create or delete a canvas board". It now also means "may delete an
// entire project and everything in it". No new credential was introduced, but
// the blast radius of that audience grew again. The mitigating facts: the JWT
// is minted only from the MCP's confidential client secret, lives 120 seconds,
// and never reaches a browser — browsers authenticate to the same namespaces by
// session cookie (see src/lib/auth/socket-handshake.ts).
//
// NOTE ON 404 vs 403: an unknown id and an id the caller cannot reach answer the
// same 403 (SEC-ERR-03), so a holder of a valid collab JWT cannot probe which
// ids exist.
//
// NOTE ON ID VALIDATION: `projectId` on the ops that address an existing
// project is `z.string().min(1)`, not `.uuid()`. That is not an oversight — it
// mirrors projects.ts, which accepts non-UUID seed/legacy ids such as
// "test-project-id" so those projects stay operable. Child-entity creation
// keeps `.uuid()` because the app's own createFolderSchema and
// createWhiteboardSchema do.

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

// Rate limiting: 600/60s per IP before auth, 120/60s per JWT subject after (see
// src/lib/api-route-helpers.ts for why one per-IP bucket is wrong for the MCP server).
// In-process; reset on restart.
const limits = createRouteRateLimits()

/** Pre-auth flood guard. Exported for unit testing. */
export const checkIpRateLimit = limits.checkIp

/** The per-actor budget, keyed on the JWT subject. Exported for unit testing. */
export const checkUserRateLimit = limits.checkUser

/** Clears both in-process rate-limit maps. For tests only. */
export const _resetIpRateLimitForTests = limits.reset

// ─────────────────────────────────────────────────────────────────────────────
// Request body.
//
// Zod discriminates on a single key, and this route keys on two (entity × op),
// so the body is parsed in two steps: an envelope that validates the pair, then
// the one schema that pair selects. The alternative — a nine-arm z.union —
// reports "no union member matched" for every mistake, which is useless to an
// agent trying to fix its own call.
//
// The field schemas mirror the app's create/update schemas in @/data/schema
// rather than importing them, because each arm needs its own id field
// alongside. The data layer re-parses with the real schemas before writing, so
// these are a fail-fast front door, not the authority.
// ─────────────────────────────────────────────────────────────────────────────

const nameSchema = z.string().min(1).max(255)
const descriptionSchema = z.string().max(1000)

/** Ids of rows that already exist: permissive, matching projects.ts. */
const existingProjectIdSchema = z.string().min(1)

const envelopeSchema = z.object({
  entity: z.enum(['project', 'folder', 'whiteboard']),
  op: z.enum(['create', 'update', 'delete']),
})

const AT_LEAST_ONE = 'Supply at least one field to update.'

const bodySchemas = {
  'project:create': z.object({
    entity: z.literal('project'),
    op: z.literal('create'),
    name: nameSchema,
    description: descriptionSchema.optional(),
  }),
  'project:update': z
    .object({
      entity: z.literal('project'),
      op: z.literal('update'),
      projectId: existingProjectIdSchema,
      name: nameSchema.optional(),
      description: descriptionSchema.optional(),
    })
    .refine((v) => v.name !== undefined || v.description !== undefined, {
      message: AT_LEAST_ONE,
    }),
  'project:delete': z.object({
    entity: z.literal('project'),
    op: z.literal('delete'),
    projectId: existingProjectIdSchema,
  }),

  'folder:create': z.object({
    entity: z.literal('folder'),
    op: z.literal('create'),
    projectId: z.string().uuid(),
    name: nameSchema,
    parentFolderId: z.string().uuid().optional(),
  }),
  // updateFolderSchema in @/data/schema exposes `name` only — a folder cannot
  // be re-parented through the app either, so this route does not invent it.
  'folder:update': z.object({
    entity: z.literal('folder'),
    op: z.literal('update'),
    folderId: z.string().uuid(),
    name: nameSchema,
  }),
  'folder:delete': z.object({
    entity: z.literal('folder'),
    op: z.literal('delete'),
    folderId: z.string().uuid(),
  }),

  'whiteboard:create': z.object({
    entity: z.literal('whiteboard'),
    op: z.literal('create'),
    projectId: z.string().uuid(),
    name: nameSchema,
    folderId: z.string().uuid().nullable().optional(),
  }),
  // Deliberately narrower than updateWhiteboardSchema: `projectId` is not
  // accepted, because moving a board to another project would apply the role
  // check to the SOURCE project and write into the destination. `canvasState`
  // and `textSource` have their own server functions and are not board
  // lifecycle.
  'whiteboard:update': z
    .object({
      entity: z.literal('whiteboard'),
      op: z.literal('update'),
      whiteboardId: z.string().uuid(),
      name: nameSchema.optional(),
      folderId: z.string().uuid().nullable().optional(),
    })
    .refine((v) => v.name !== undefined || v.folderId !== undefined, {
      message: AT_LEAST_ONE,
    }),
  'whiteboard:delete': z.object({
    entity: z.literal('whiteboard'),
    op: z.literal('delete'),
    whiteboardId: z.string().uuid(),
  }),
} as const

type BodyKey = keyof typeof bodySchemas
type Body = {
  [K in BodyKey]: z.infer<(typeof bodySchemas)[K]>
}[BodyKey]

/**
 * Handle one MCP lifecycle request.
 *
 * Exported so the unit tests exercise the real code path rather than a copy of
 * it. `server.handlers.POST` below is a one-line delegation.
 */
export async function handleMcpLifecycleRequest(
  request: Request,
): Promise<Response> {
  const auth = await authenticateCollabRequest(request, limits)
  if ('response' in auth) return auth.response
  const userId = auth.userId

  const read = await readCollabJsonBody(request)
  if ('response' in read) return read.response
  const rawBody = read.body
  const envelope = envelopeSchema.safeParse(rawBody)
  if (!envelope.success) {
    return jsonError('invalid_request', formatZodIssue(envelope.error), 400)
  }
  const key: BodyKey = `${envelope.data.entity}:${envelope.data.op}`
  const parsed = bodySchemas[key].safeParse(rawBody)
  if (!parsed.success) {
    return jsonError('invalid_request', formatZodIssue(parsed.error), 400)
  }
  const body: Body = parsed.data

  // ── Resolve the project the operation targets, and the role it needs ───────
  const resolved = await resolveTarget(body)
  if (resolved.missing) return forbiddenResponse()

  // ── Role gate ──────────────────────────────────────────────────────────────
  // `project:create` has no project to gate on: any authenticated user may
  // create one, exactly as createProjectFn allows. Every other op resolves a
  // project first and is checked against it.
  if (resolved.projectId !== null) {
    const { requireServerFnRole } = await import('@/lib/auth/require-role')
    try {
      await requireServerFnRole(userId, resolved.projectId, resolved.minRole)
    } catch {
      return forbiddenResponse()
    }
  }

  // ── Folder ownership ───────────────────────────────────────────────────────
  // A folder id in the body must belong to the project being written to; the
  // role gate above only covered that project. Same response as a role denial.
  if (resolved.projectId !== null) {
    const folderRef =
      body.entity === 'folder' && body.op === 'create'
        ? body.parentFolderId
        : body.entity === 'whiteboard' &&
            (body.op === 'create' || body.op === 'update')
          ? body.folderId
          : undefined
    const { assertFolderInProject } = await import('@/lib/auth/require-role')
    try {
      await assertFolderInProject(folderRef, resolved.projectId)
    } catch {
      return jsonError(
        'FORBIDDEN',
        'You do not have access to perform this action.',
        403,
      )
    }
  }

  // ── Perform ────────────────────────────────────────────────────────────────
  try {
    return await perform(body, userId)
  } catch (error) {
    const { FolderNotFoundError } = await import('@/data/folder-placement')
    if (error instanceof FolderNotFoundError) {
      return jsonError('invalid_request', error.message, 400)
    }
    // The data layer wraps driver errors in its own message; log it server-side
    // and return a generic failure so no SQL detail reaches the caller.
    console.error('[mcp-lifecycle] operation failed', error)
    return jsonError('server_error', 'The lifecycle operation failed.', 500)
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Target resolution
// ─────────────────────────────────────────────────────────────────────────────

type EffectiveRole = 'VIEWER' | 'EDITOR' | 'ADMIN' | 'OWNER'

interface ResolvedTarget {
  /** null only for `project:create`, which has no project to check. */
  projectId: string | null
  minRole: EffectiveRole
  /** True when the addressed row does not exist; answered like a refusal. */
  missing?: true
}

/**
 * Map one request to the project it touches and the role that op requires.
 *
 * Create ops take the project id from the body and let the role check reject an
 * unknown project as 403 — the same choice /api/canvas-boards makes, since a
 * caller naming a project it cannot see should not learn whether it exists.
 * Ops that address an existing row resolve through that row; a missing row is
 * answered exactly like a refusal, so ids cannot be probed.
 */
async function resolveTarget(body: Body): Promise<ResolvedTarget> {
  if (body.entity === 'project') {
    if (body.op === 'create') {
      return { projectId: null, minRole: 'OWNER' }
    }
    const { findProjectById } = await import('@/data/project')
    const project = await findProjectById(body.projectId)
    if (!project) {
      return { projectId: null, minRole: 'OWNER', missing: true }
    }
    return {
      projectId: body.projectId,
      minRole: body.op === 'delete' ? 'OWNER' : 'ADMIN',
    }
  }

  if (body.entity === 'folder') {
    if (body.op === 'create') {
      return { projectId: body.projectId, minRole: 'EDITOR' }
    }
    const { getFolderProjectId } = await import('@/data/resolve-project')
    const projectId = await getFolderProjectId(body.folderId)
    if (!projectId) {
      return { projectId: null, minRole: 'EDITOR', missing: true }
    }
    return { projectId, minRole: 'EDITOR' }
  }

  if (body.op === 'create') {
    return { projectId: body.projectId, minRole: 'EDITOR' }
  }
  const { getWhiteboardProjectId } = await import('@/data/resolve-project')
  const projectId = await getWhiteboardProjectId(body.whiteboardId)
  if (!projectId) {
    return { projectId: null, minRole: 'EDITOR', missing: true }
  }
  return { projectId, minRole: 'EDITOR' }
}

// ─────────────────────────────────────────────────────────────────────────────
// Execution — every arm delegates to the same data-layer function the
// session-cookie server functions call. Nothing is reimplemented here.
// ─────────────────────────────────────────────────────────────────────────────

async function perform(body: Body, userId: string): Promise<Response> {
  if (body.entity === 'project') {
    const { createProject, deleteProject, updateProject } =
      await import('@/data/project')
    if (body.op === 'create') {
      // ownerId comes from the JWT subject. An ownerId in the body is not read.
      const project = await createProject({
        name: body.name,
        ...(body.description !== undefined
          ? { description: body.description }
          : {}),
        ownerId: userId,
      })
      return jsonOk({ project })
    }
    if (body.op === 'update') {
      const project = await updateProject(body.projectId, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined
          ? { description: body.description }
          : {}),
      })
      return jsonOk({ project })
    }
    const project = await deleteProject(body.projectId)
    return jsonOk({ project })
  }

  if (body.entity === 'folder') {
    const { createFolder, deleteFolder, updateFolder } =
      await import('@/data/folder')
    if (body.op === 'create') {
      const folder = await createFolder({
        name: body.name,
        projectId: body.projectId,
        ...(body.parentFolderId !== undefined
          ? { parentFolderId: body.parentFolderId }
          : {}),
      })
      return jsonOk({ folder })
    }
    if (body.op === 'update') {
      const folder = await updateFolder(body.folderId, { name: body.name })
      return jsonOk({ folder })
    }
    const folder = await deleteFolder(body.folderId)
    return jsonOk({ folder })
  }

  const { createWhiteboard, deleteWhiteboard, updateWhiteboard } =
    await import('@/data/whiteboard')
  if (body.op === 'create') {
    const whiteboard = await createWhiteboard({
      name: body.name,
      projectId: body.projectId,
      ...(body.folderId !== undefined ? { folderId: body.folderId } : {}),
    })
    return jsonOk({ whiteboard })
  }
  if (body.op === 'update') {
    const whiteboard = await updateWhiteboard(body.whiteboardId, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.folderId !== undefined ? { folderId: body.folderId } : {}),
    })
    return jsonOk({ whiteboard })
  }
  const whiteboard = await deleteWhiteboard(body.whiteboardId)
  return jsonOk({ whiteboard })
}

export const Route = createFileRoute('/api/mcp-lifecycle')({
  server: {
    handlers: {
      POST: async ({ request }) => handleMcpLifecycleRequest(request),
    },
  },
})
