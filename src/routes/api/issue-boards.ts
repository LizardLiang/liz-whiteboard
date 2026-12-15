// src/routes/api/issue-boards.ts
// Server-to-server endpoint: issue boards, issues, states and labels for the
// MCP backend, which has no session cookie. Copied from canvas-boards.ts, so
// the security model is the same; read that file's header for the reasoning.
//
// SECURITY MODEL:
//   - Auth: `Authorization: Bearer <collab-audience JWT>` checked by
//     `validateCollabToken`, the verifier the socket handshake uses. The acting
//     user is the JWT `sub`, never a body field.
//   - Authorization: `requireServerFnRole(sub, projectId, role)`. Reads need
//     VIEWER, writes EDITOR. An op naming a board, issue, state or label takes
//     its project from the stored row; board_list, board_create and a code
//     lookup by projectId take it from the body, and the role check runs on
//     that project before a code or title is looked up.
//   - Rate limit: 600/60s per IP pre-auth, 120/60s per JWT subject post-auth.
//   - Issues created here carry `source: 'ai'` and the caller's `sourceLabel`.
//
// IDENTITY: an issue is addressed by its uuid (`issueId`) or by its code
// (`code`, e.g. SIP-01, resolved with findIssueByCode inside the project).
// Writes resolve to the uuid first. Every issue in a reply carries `ref`
// ("SIP-01 (uuid)") so a caller can quote both.
//
// NOTE ON 404 vs 403: an unknown id answers 404 before the role check, as in
// canvas-boards.ts, so an agent can tell a typo from a permission problem.

import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'
import type { IssueBoard, IssueLabelRecord, IssueRecord } from '@/data/models'
import { emitBoardChanged } from '@/lib/issue-board/emit'
import { issueCodeFormatter } from '@/lib/issue-board/issue-key'
import { createFixedWindowRateLimiter, extractClientIp } from '@/lib/rate-limit'

const _ipRateLimiter = createFixedWindowRateLimiter({
  max: 600,
  windowMs: 60_000,
})

const _userRateLimiter = createFixedWindowRateLimiter({
  max: 120,
  windowMs: 60_000,
})

/** Pre-auth flood guard. Exported for unit testing. */
export function checkIpRateLimit(ip: string): boolean {
  return _ipRateLimiter.check(ip)
}

/** Per-actor budget keyed on the JWT subject. Exported for unit testing. */
export function checkUserRateLimit(userId: string): boolean {
  return _userRateLimiter.check(userId)
}

/** Clears both in-process rate-limit maps. For tests only. */
export function _resetIpRateLimitForTests(): void {
  _ipRateLimiter.reset()
  _userRateLimiter.reset()
}

// ─────────────────────────────────────────────────────────────────────────────
// Request body: a discriminated union on `op`. The data layer re-parses with
// the real schemas before writing; these are a fail-fast front door.
// ─────────────────────────────────────────────────────────────────────────────

const uuid = z.string().uuid()
const nameSchema = z.string().min(1).max(255)
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

/** Selects one issue: its uuid, or its code plus the board or project it lives in. */
const issueSelector = {
  issueId: uuid.optional(),
  code: z.string().min(1).max(32).optional(),
  boardId: uuid.optional(),
  projectId: uuid.optional(),
}

const issueFields = {
  title: z.string().min(1).max(500),
  notes: z.string().max(32000),
  state: z.string().min(1).max(64),
  priority: z.number().int().min(0).max(4),
  milestone: z.string().max(120).nullable(),
  startDate: dateSchema.nullable(),
  dueDate: dateSchema.nullable(),
  parent: z.string().min(1).max(64).nullable(),
  labels: z.array(z.string().min(1).max(40)).max(50),
}

const bodySchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('board_list'), projectId: uuid }),
  z.object({
    op: z.literal('board_create'),
    projectId: uuid,
    name: nameSchema,
    key: z.string().min(1).max(8).optional(),
    folderId: uuid.nullable().optional(),
  }),
  z.object({
    op: z.literal('board_update'),
    boardId: uuid,
    name: nameSchema.optional(),
    key: z.string().min(1).max(8).optional(),
    folderId: uuid.nullable().optional(),
  }),
  z.object({
    op: z.literal('board_delete'),
    boardId: uuid,
    confirmName: z.string().min(1),
  }),
  z.object({
    op: z.literal('issue_add'),
    boardId: uuid,
    title: issueFields.title,
    notes: issueFields.notes.optional(),
    state: issueFields.state.optional(),
    priority: issueFields.priority.optional(),
    milestone: issueFields.milestone.optional(),
    startDate: issueFields.startDate.optional(),
    dueDate: issueFields.dueDate.optional(),
    parent: issueFields.parent.optional(),
    labels: issueFields.labels.optional(),
    sourceLabel: z.string().max(80).nullable().optional(),
  }),
  z.object({
    op: z.literal('issue_list'),
    boardId: uuid,
    tab: z.enum(['all', 'active', 'done', 'ai']).optional(),
    state: issueFields.state.optional(),
    label: z.string().min(1).max(40).optional(),
    parent: z.string().min(1).max(64).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).optional(),
  }),
  z.object({ op: z.literal('issue_get'), ...issueSelector }),
  z.object({
    op: z.literal('issue_update'),
    ...issueSelector,
    title: issueFields.title.optional(),
    notes: issueFields.notes.optional(),
    state: issueFields.state.optional(),
    priority: issueFields.priority.optional(),
    milestone: issueFields.milestone.optional(),
    startDate: issueFields.startDate.optional(),
    dueDate: issueFields.dueDate.optional(),
    parent: issueFields.parent.optional(),
    labels: issueFields.labels.optional(),
    expectedRevision: z.number().int().min(0).optional(),
  }),
  z.object({ op: z.literal('issue_complete'), ...issueSelector }),
  z.object({
    op: z.literal('issue_delete'),
    ...issueSelector,
    confirmTitle: z.string().min(1),
  }),
  z.object({ op: z.literal('state_list'), boardId: uuid }),
  z.object({
    op: z.literal('state_create'),
    boardId: uuid,
    label: z.string().min(1).max(32),
    color: z.string().max(16).optional(),
  }),
  z.object({
    op: z.literal('state_update'),
    stateId: uuid,
    label: z.string().min(1).max(32).optional(),
    color: z.string().max(16).optional(),
  }),
  z.object({
    op: z.literal('state_delete'),
    stateId: uuid,
    reassignTo: uuid.optional(),
  }),
  z.object({ op: z.literal('label_list'), boardId: uuid }),
  z.object({
    op: z.literal('label_create'),
    boardId: uuid,
    name: z.string().min(1).max(40),
    color: z.string().max(16).optional(),
  }),
  z.object({
    op: z.literal('label_update'),
    labelId: uuid,
    name: z.string().min(1).max(40).optional(),
    color: z.string().max(16).optional(),
  }),
  z.object({
    op: z.literal('label_delete'),
    labelId: uuid,
    reassignTo: uuid.optional(),
    force: z.boolean().optional(),
  }),
])

type Body = z.infer<typeof bodySchema>

/** A failure with the HTTP status and error code the caller sees. */
class RouteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

const notFound = (what: string) =>
  new RouteError(404, 'NOT_FOUND', `${what} not found.`)
const badRequest = (message: string) =>
  new RouteError(400, 'invalid_request', message)

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// ─────────────────────────────────────────────────────────────────────────────
// Handler
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Handle one issue-board request. Exported so the unit tests exercise the real
 * code path; `server.handlers.POST` below is a one-line delegation.
 */
export async function handleIssueBoardRequest(
  request: Request,
): Promise<Response> {
  if (!checkIpRateLimit(extractClientIp(request))) {
    return jsonError(
      'too_many_requests',
      'Rate limit exceeded. Try again in 60 seconds.',
      429,
      { 'Retry-After': '60' },
    )
  }

  const authHeader = request.headers.get('authorization') ?? ''
  const [scheme, token] = authHeader.split(' ')
  if (scheme.toLowerCase() !== 'bearer' || !token) {
    return jsonError(
      'invalid_token',
      'Authorization: Bearer <collab token> is required.',
      401,
    )
  }

  const { validateCollabToken } = await import('@/lib/oauth/collab-verify')
  let userId: string
  try {
    const payload = await validateCollabToken(token)
    userId = payload.sub
  } catch {
    return jsonError(
      'invalid_token',
      'The collaboration token is not valid.',
      401,
    )
  }

  if (!checkUserRateLimit(userId)) {
    return jsonError(
      'too_many_requests',
      'Rate limit exceeded for this user. Try again in 60 seconds.',
      429,
      { 'Retry-After': '60' },
    )
  }

  const contentType = request.headers.get('content-type') ?? ''
  if (!contentType.includes('application/json')) {
    return jsonError(
      'invalid_request',
      'Content-Type must be application/json',
      400,
    )
  }

  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return jsonError('invalid_request', 'Could not parse request body', 400)
  }

  const parsed = bodySchema.safeParse(rawBody)
  if (!parsed.success) {
    return jsonError('invalid_request', formatZodIssue(parsed.error), 400)
  }

  try {
    return jsonOk(await perform(userId, parsed.data))
  } catch (error) {
    if (error instanceof RouteError) {
      return jsonError(error.code, error.message, error.status)
    }
    if (error instanceof z.ZodError) {
      return jsonError('invalid_request', formatZodIssue(error), 400)
    }
    const { IssueConflictError } = await import('@/data/issue')
    if (error instanceof IssueConflictError) {
      return jsonError('conflict', error.message, 409, undefined, {
        currentRevision: error.currentRevision,
      })
    }
    // The data layer throws plain Errors whose text is meant for the caller
    // ("Key SIP is already used by board X"); any other non-driver Error is echoed
    // the same way. A driver error is not safe to echo.
    if (error instanceof Error && !isDriverError(error)) {
      return jsonError('invalid_request', error.message, 400)
    }
    console.error('[issue-boards] operation failed', error)
    return jsonError('server_error', 'The issue board operation failed.', 500)
  }
}

function isDriverError(error: Error): boolean {
  const code = (error as { code?: unknown }).code
  return (
    error.name === 'SQLiteError' ||
    (typeof code === 'string' && code.includes('SQLITE'))
  )
}

// ─────────────────────────────────────────────────────────────────────────────
// Authorisation helpers
// ─────────────────────────────────────────────────────────────────────────────

type Role = 'VIEWER' | 'EDITOR'

async function requireRole(
  userId: string,
  projectId: string,
  role: Role,
): Promise<void> {
  const { requireServerFnRole } = await import('@/lib/auth/require-role')
  try {
    await requireServerFnRole(userId, projectId, role)
  } catch {
    throw new RouteError(
      403,
      'FORBIDDEN',
      'You do not have access to perform this action.',
    )
  }
}

async function boardProject(boardId: string): Promise<string> {
  const { getIssueBoardProjectId } = await import('@/data/resolve-project')
  const projectId = await getIssueBoardProjectId(boardId)
  if (!projectId) throw notFound('Issue board')
  return projectId
}

/** Project of a board, after the role check. */
async function authorizeBoard(
  userId: string,
  boardId: string,
  role: Role,
): Promise<string> {
  const projectId = await boardProject(boardId)
  await requireRole(userId, projectId, role)
  return projectId
}

/** The issue a selector names, after the role check; the code is looked up only for a permitted caller. */
async function resolveIssue(
  userId: string,
  sel: {
    issueId?: string
    code?: string
    boardId?: string
    projectId?: string
  },
  role: Role,
): Promise<{ issueId: string; boardId: string; projectId: string }> {
  const { findIssueByCode, findIssueById } = await import('@/data/issue')
  const { getIssueProjectId } = await import('@/data/resolve-project')

  if (sel.issueId) {
    const projectId = await getIssueProjectId(sel.issueId)
    if (!projectId) throw notFound('Issue')
    await requireRole(userId, projectId, role)
    const issue = await findIssueById(sel.issueId)
    if (!issue || (sel.boardId && issue.boardId !== sel.boardId)) {
      throw notFound('Issue')
    }
    return { issueId: issue.id, boardId: issue.boardId, projectId }
  }
  if (!sel.code) throw badRequest('Give issueId or code.')

  let projectId: string
  if (sel.boardId) {
    projectId = await boardProject(sel.boardId)
  } else if (sel.projectId) {
    projectId = sel.projectId
  } else {
    throw badRequest('A code needs boardId or projectId to say where to look.')
  }
  await requireRole(userId, projectId, role)
  const issue = await findIssueByCode(projectId, sel.code)
  if (!issue || (sel.boardId && issue.boardId !== sel.boardId)) {
    throw notFound(`Issue ${sel.code}`)
  }
  return { issueId: issue.id, boardId: issue.boardId, projectId }
}

// ─────────────────────────────────────────────────────────────────────────────
// Shapes returned to the caller
// ─────────────────────────────────────────────────────────────────────────────

function boardShape(board: IssueBoard) {
  return {
    id: board.id,
    name: board.name,
    key: board.key,
    projectId: board.projectId,
    folderId: board.folderId,
    nextNumber: board.nextNumber,
  }
}

function issueShape(issue: IssueRecord, board: IssueBoard, withNotes: boolean) {
  const codeOf = issueCodeFormatter(board)
  const code = codeOf(issue.number)
  return {
    id: issue.id,
    code,
    ref: `${code} (${issue.id})`,
    boardId: issue.boardId,
    title: issue.title,
    ...(withNotes ? { notes: issue.notes } : {}),
    state: {
      id: issue.state.id,
      label: issue.state.label,
      isCompleted: issue.state.isCompleted,
    },
    priority: issue.priority,
    milestone: issue.milestone,
    startDate: issue.startDate,
    dueDate: issue.dueDate,
    labels: issue.labels.map((l) => ({ id: l.id, name: l.name })),
    parent:
      issue.parentId && issue.parentNumber !== null
        ? {
            id: issue.parentId,
            code: codeOf(issue.parentNumber),
            ref: `${codeOf(issue.parentNumber)} (${issue.parentId})`,
            title: issue.parentTitle,
          }
        : null,
    childCount: issue.childCount,
    completedChildCount: issue.completedChildCount,
    source: issue.source,
    sourceLabel: issue.sourceLabel,
    createdBy: issue.createdByName,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
    completedAt: issue.completedAt,
    revision: issue.revision,
  }
}

async function loadIssue(issueId: string, withNotes: boolean) {
  const { findIssueById } = await import('@/data/issue')
  const { findIssueBoardById } = await import('@/data/issue-board')
  const issue = await findIssueById(issueId)
  if (!issue) throw notFound('Issue')
  const board = await findIssueBoardById(issue.boardId)
  if (!board) throw notFound('Issue board')
  return issueShape(issue, board, withNotes)
}

// ─────────────────────────────────────────────────────────────────────────────
// Field resolution: names an agent can type become ids on the board
// ─────────────────────────────────────────────────────────────────────────────

async function resolveState(boardId: string, text: string): Promise<string> {
  const { listIssueStates } = await import('@/data/issue-state')
  const states = await listIssueStates(boardId)
  const byId = UUID_RE.test(text) ? states.find((s) => s.id === text) : null
  const hit =
    byId ?? states.find((s) => s.label.toLowerCase() === text.toLowerCase())
  if (!hit) {
    throw badRequest(
      `No state "${text}" on this board. States: ${states.map((s) => s.label).join(', ')}.`,
    )
  }
  return hit.id
}

/** Label names to ids; a name the board does not have yet is created. */
async function resolveLabels(
  boardId: string,
  names: Array<string>,
): Promise<Array<string>> {
  const { createIssueLabel, listIssueLabels } = await import(
    '@/data/issue-label'
  )
  const existing = await listIssueLabels(boardId)
  const ids: Array<string> = []
  for (const name of names) {
    const hit = existing.find(
      (l) => l.name.toLowerCase() === name.trim().toLowerCase(),
    )
    if (hit) {
      ids.push(hit.id)
      continue
    }
    let created: IssueLabelRecord
    try {
      created = await createIssueLabel({ boardId, name })
    } catch (error) {
      // A concurrent request may have just made the same label.
      const raced = (await listIssueLabels(boardId)).find(
        (l) => l.name.toLowerCase() === name.trim().toLowerCase(),
      )
      if (!raced) throw error
      existing.push(raced)
      ids.push(raced.id)
      continue
    }
    existing.push(created)
    ids.push(created.id)
    // The label exists even if the write that named it is refused later.
    emitBoardChanged(boardId)
  }
  return ids
}

/** A parent given as a uuid or a code on the same board. */
async function resolveParent(
  userId: string,
  boardId: string,
  projectId: string,
  text: string,
): Promise<string> {
  if (UUID_RE.test(text)) return text
  const resolved = await resolveIssue(
    userId,
    { code: text, projectId },
    'EDITOR',
  )
  if (resolved.boardId !== boardId) {
    throw badRequest('Parent issue is not on this issue board.')
  }
  return resolved.issueId
}

// ─────────────────────────────────────────────────────────────────────────────
// Operations
// ─────────────────────────────────────────────────────────────────────────────

async function perform(userId: string, body: Body): Promise<unknown> {
  const boards = await import('@/data/issue-board')
  const issues = await import('@/data/issue')
  const states = await import('@/data/issue-state')
  const labels = await import('@/data/issue-label')
  const { emitIssueChanged } = await import('@/lib/issue-board/emit')

  switch (body.op) {
    case 'board_list': {
      await requireRole(userId, body.projectId, 'VIEWER')
      const list = await boards.findIssueBoardsByProject(body.projectId)
      return { boards: list.map(boardShape) }
    }
    case 'board_create': {
      await requireRole(userId, body.projectId, 'EDITOR')
      const board = await boards.createIssueBoard({
        name: body.name,
        projectId: body.projectId,
        folderId: body.folderId ?? null,
        ...(body.key !== undefined ? { key: body.key } : {}),
      })
      return { board: boardShape(board) }
    }
    case 'board_update': {
      await authorizeBoard(userId, body.boardId, 'EDITOR')
      const board = await boards.updateIssueBoard(body.boardId, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.key !== undefined ? { key: body.key } : {}),
        ...(body.folderId !== undefined ? { folderId: body.folderId } : {}),
      })
      emitBoardChanged(board.id)
      return { board: boardShape(board) }
    }
    case 'board_delete': {
      await authorizeBoard(userId, body.boardId, 'EDITOR')
      const board = await boards.findIssueBoardById(body.boardId)
      if (!board) throw notFound('Issue board')
      if (board.name !== body.confirmName) {
        throw badRequest(
          'confirmName does not match the current name of this issue board. Nothing was deleted.',
        )
      }
      await boards.deleteIssueBoard(body.boardId)
      emitBoardChanged(body.boardId)
      return { board: boardShape(board) }
    }

    case 'issue_add': {
      const projectId = await authorizeBoard(userId, body.boardId, 'EDITOR')
      const created = await issues.createIssue(
        {
          boardId: body.boardId,
          title: body.title,
          ...(body.notes !== undefined ? { notes: body.notes } : {}),
          ...(body.state !== undefined
            ? { stateId: await resolveState(body.boardId, body.state) }
            : {}),
          ...(body.priority !== undefined ? { priority: body.priority } : {}),
          ...(body.milestone !== undefined
            ? { milestone: body.milestone }
            : {}),
          ...(body.startDate !== undefined
            ? { startDate: body.startDate }
            : {}),
          ...(body.dueDate !== undefined ? { dueDate: body.dueDate } : {}),
          ...(body.parent
            ? {
                parentId: await resolveParent(
                  userId,
                  body.boardId,
                  projectId,
                  body.parent,
                ),
              }
            : {}),
          ...(body.labels
            ? { labelIds: await resolveLabels(body.boardId, body.labels) }
            : {}),
          source: 'ai',
          sourceLabel: body.sourceLabel ?? null,
        },
        userId,
      )
      emitIssueChanged(created.boardId, [created.id])
      if (body.labels) emitBoardChanged(created.boardId)
      return { issue: await loadIssue(created.id, true) }
    }
    case 'issue_list': {
      await authorizeBoard(userId, body.boardId, 'VIEWER')
      const board = await boards.findIssueBoardById(body.boardId)
      if (!board) throw notFound('Issue board')
      const filter: Parameters<typeof issues.listIssues>[1] = {}
      if (body.tab) filter.tab = body.tab
      if (body.state)
        filter.stateId = await resolveState(body.boardId, body.state)
      if (body.label) {
        const all = await labels.listIssueLabels(body.boardId)
        const hit = all.find(
          (l) => l.name.toLowerCase() === body.label!.toLowerCase(),
        )
        if (!hit) throw badRequest(`No label "${body.label}" on this board.`)
        filter.labelId = hit.id
      }
      if (body.parent) {
        const parent = await resolveIssue(
          userId,
          UUID_RE.test(body.parent)
            ? { issueId: body.parent, boardId: body.boardId }
            : { code: body.parent, boardId: body.boardId },
          'VIEWER',
        )
        filter.parentId = parent.issueId
      }
      filter.limit = body.limit ?? 100
      filter.offset = body.offset ?? 0
      const rows = await issues.listIssues(body.boardId, filter)
      return {
        board: boardShape(board),
        issues: rows.map((r) => issueShape(r, board, false)),
        limit: filter.limit,
        offset: filter.offset,
      }
    }
    case 'issue_get': {
      const target = await resolveIssue(userId, body, 'VIEWER')
      return { issue: await loadIssue(target.issueId, true) }
    }
    case 'issue_update': {
      const target = await resolveIssue(userId, body, 'EDITOR')
      const patch: Parameters<typeof issues.updateIssue>[1] = {}
      if (body.title !== undefined) patch.title = body.title
      if (body.notes !== undefined) patch.notes = body.notes
      if (body.state !== undefined) {
        patch.stateId = await resolveState(target.boardId, body.state)
      }
      if (body.priority !== undefined) patch.priority = body.priority
      if (body.milestone !== undefined) patch.milestone = body.milestone
      if (body.startDate !== undefined) patch.startDate = body.startDate
      if (body.dueDate !== undefined) patch.dueDate = body.dueDate
      if (body.parent !== undefined) {
        patch.parentId =
          body.parent === null
            ? null
            : await resolveParent(
                userId,
                target.boardId,
                target.projectId,
                body.parent,
              )
      }
      if (body.labels !== undefined) {
        patch.labelIds = await resolveLabels(target.boardId, body.labels)
      }
      if (body.expectedRevision !== undefined) {
        patch.expectedRevision = body.expectedRevision
      }
      if (
        Object.keys(patch).length === 0 ||
        (Object.keys(patch).length === 1 &&
          patch.expectedRevision !== undefined)
      ) {
        throw badRequest('Give at least one field to change.')
      }
      await issues.updateIssue(target.issueId, patch)
      emitIssueChanged(target.boardId, [target.issueId])
      if (body.labels !== undefined) emitBoardChanged(target.boardId)
      return { issue: await loadIssue(target.issueId, true) }
    }
    case 'issue_complete': {
      const target = await resolveIssue(userId, body, 'EDITOR')
      const all = await states.listIssueStates(target.boardId)
      const done = all.find((s) => s.isCompleted)
      if (!done) throw badRequest('This board has no completed state.')
      await issues.updateIssue(target.issueId, { stateId: done.id })
      emitIssueChanged(target.boardId, [target.issueId])
      return { issue: await loadIssue(target.issueId, false) }
    }
    case 'issue_delete': {
      const target = await resolveIssue(userId, body, 'EDITOR')
      const issue = await issues.findIssueById(target.issueId)
      if (!issue) throw notFound('Issue')
      if (issue.title !== body.confirmTitle) {
        throw badRequest(
          'confirmTitle does not match the current title of this issue. Nothing was deleted.',
        )
      }
      const shaped = await loadIssue(target.issueId, false)
      await issues.deleteIssue(target.issueId)
      emitIssueChanged(target.boardId, [target.issueId])
      return { issue: shaped }
    }

    case 'state_list': {
      await authorizeBoard(userId, body.boardId, 'VIEWER')
      return { states: await states.listIssueStates(body.boardId) }
    }
    case 'state_create': {
      await authorizeBoard(userId, body.boardId, 'EDITOR')
      const state = await states.createIssueState({
        boardId: body.boardId,
        label: body.label,
        ...(body.color !== undefined ? { color: body.color as never } : {}),
      })
      emitBoardChanged(body.boardId)
      return { state }
    }
    case 'state_update': {
      const { getIssueStateProjectId } = await import('@/data/resolve-project')
      const projectId = await getIssueStateProjectId(body.stateId)
      if (!projectId) throw notFound('Issue state')
      await requireRole(userId, projectId, 'EDITOR')
      const state = await states.updateIssueState(body.stateId, {
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...(body.color !== undefined ? { color: body.color as never } : {}),
      })
      emitBoardChanged(state.boardId)
      return { state }
    }
    case 'state_delete': {
      const { getIssueStateProjectId } = await import('@/data/resolve-project')
      const projectId = await getIssueStateProjectId(body.stateId)
      if (!projectId) throw notFound('Issue state')
      await requireRole(userId, projectId, 'EDITOR')
      const state = await states.findIssueStateById(body.stateId)
      const result = await states.deleteIssueState(
        body.stateId,
        body.reassignTo,
      )
      if (state) {
        emitBoardChanged(state.boardId)
        if (result.reassigned > 0) emitIssueChanged(state.boardId, [])
      }
      return result
    }

    case 'label_list': {
      await authorizeBoard(userId, body.boardId, 'VIEWER')
      return { labels: await labels.listIssueLabels(body.boardId) }
    }
    case 'label_create': {
      await authorizeBoard(userId, body.boardId, 'EDITOR')
      const label = await labels.createIssueLabel({
        boardId: body.boardId,
        name: body.name,
        ...(body.color !== undefined ? { color: body.color as never } : {}),
      })
      emitBoardChanged(body.boardId)
      return { label }
    }
    case 'label_update': {
      const { getIssueLabelProjectId } = await import('@/data/resolve-project')
      const projectId = await getIssueLabelProjectId(body.labelId)
      if (!projectId) throw notFound('Issue label')
      await requireRole(userId, projectId, 'EDITOR')
      const label = await labels.updateIssueLabel(body.labelId, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.color !== undefined ? { color: body.color as never } : {}),
      })
      emitBoardChanged(label.boardId)
      return { label }
    }
    case 'label_delete': {
      const { getIssueLabelProjectId } = await import('@/data/resolve-project')
      const projectId = await getIssueLabelProjectId(body.labelId)
      if (!projectId) throw notFound('Issue label')
      await requireRole(userId, projectId, 'EDITOR')
      const label = await labels.findIssueLabelById(body.labelId)
      const inUse = await labels.countIssuesWithLabel(body.labelId)
      if (inUse > 0 && !body.reassignTo && !body.force) {
        throw badRequest(
          `${inUse} issue(s) carry this label. Pass reassignTo (another label id) to move them, or force: true to drop the label from them.`,
        )
      }
      const result = await labels.deleteIssueLabel(
        body.labelId,
        body.reassignTo,
      )
      if (label) {
        emitBoardChanged(label.boardId)
        if (result.affected > 0) emitIssueChanged(label.boardId, [])
      }
      return result
    }
  }
}

export const Route = createFileRoute('/api/issue-boards')({
  server: {
    handlers: {
      POST: async ({ request }) => handleIssueBoardRequest(request),
    },
  },
})

// ─────────────────────────────────────────────────────────────────────────────
// Responses
// ─────────────────────────────────────────────────────────────────────────────

function jsonOk(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  })
}

function jsonError(
  error: string,
  message: string,
  status: number,
  extraHeaders: Record<string, string> = {},
  extra: Record<string, unknown> = {},
): Response {
  return new Response(
    JSON.stringify({ error, error_description: message, message, ...extra }),
    {
      status,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...extraHeaders,
      },
    },
  )
}

/** First Zod issue, rendered as "<path>: <message>" without echoing the value. */
function formatZodIssue(error: z.ZodError): string {
  const rendered = error.issues
    .slice(0, 1)
    .map((issue) => {
      const path = issue.path.join('.')
      return path ? `${path}: ${issue.message}` : issue.message
    })
    .join('')
  return rendered || 'Invalid request body'
}
