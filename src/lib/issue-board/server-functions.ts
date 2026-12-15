// src/lib/issue-board/server-functions.ts
// Server functions for the issue tracker: board lifecycle, issues, states and
// labels. Authorisation is the existing project-role machinery, as for canvas
// boards: VIEWER to read, EDITOR to write. Every handler resolves the project
// of the thing it touches (a board, issue, state or label id) and calls
// requireServerFnRole itself, which is what the require-server-fn-authz lint
// rule checks. An unknown id and a forbidden id both surface as ForbiddenError
// (SEC-ERR-03), so a probe cannot enumerate ids.

import { createServerFn } from '@tanstack/react-start'
import { z } from 'zod'
import type { EffectiveRole } from '@/data/permission'
import type {
  IssueAttachmentRecord,
  IssueBoard,
  IssueLabelRecord,
  IssueRecord,
  IssueStateRecord,
} from '@/data/models'
import { requireAuth } from '@/lib/auth/middleware'
import { requireServerFnRole } from '@/lib/auth/require-role'
import { findEffectiveRole } from '@/data/permission'
import {
  getIssueAttachmentProjectId,
  getIssueBoardProjectId,
  getIssueLabelProjectId,
  getIssueProjectId,
  getIssueStateProjectId,
} from '@/data/resolve-project'
import {
  createIssueBoard,
  deleteIssueBoard,
  findIssueBoardById,
  updateIssueBoard,
} from '@/data/issue-board'
import {
  clearCompletedIssues,
  createIssue,
  deleteIssue,
  deleteIssues,
  findIssueById,
  findIssueByNumber,
  listIssues,
  moveIssuesToState,
  updateIssue,
} from '@/data/issue'
import {
  deleteIssueAttachment,
  listIssueAttachments,
} from '@/data/issue-attachment'
import {
  countIssuesInState,
  createIssueState,
  deleteIssueState,
  listIssueStates,
  moveIssueState,
  updateIssueState,
} from '@/data/issue-state'
import {
  countIssuesWithLabel,
  createIssueLabel,
  deleteIssueLabel,
  listIssueLabels,
  updateIssueLabel,
} from '@/data/issue-label'
import {
  createIssueBoardSchema,
  createIssueLabelSchema,
  createIssueSchema,
  createIssueStateSchema,
  updateIssueBoardSchema,
  updateIssueLabelSchema,
  updateIssueSchema,
  updateIssueStateSchema,
} from '@/data/schema'

const idSchema = z.string().uuid()

/** Everything an issue board page needs in one round-trip. */
export interface IssueBoardPageData {
  board: IssueBoard
  states: Array<IssueStateRecord>
  labels: Array<IssueLabelRecord>
  issues: Array<IssueRecord>
  viewerRole: EffectiveRole | null
}

/**
 * Load an issue board with its states, labels and issues.
 * @requires viewer
 */
export const getIssueBoardPage = createServerFn({ method: 'GET' })
  .inputValidator((boardId: unknown) => idSchema.parse(boardId))
  .handler(
    requireAuth(
      async ({ user }, boardId): Promise<IssueBoardPageData | null> => {
        const projectId = await getIssueBoardProjectId(boardId)
        await requireServerFnRole(user.id, projectId, 'VIEWER')
        const board = await findIssueBoardById(boardId)
        if (!board) return null
        const [states, labels, issues, viewerRole] = await Promise.all([
          listIssueStates(boardId),
          listIssueLabels(boardId),
          listIssues(boardId),
          findEffectiveRole(user.id, projectId!),
        ])
        return { board, states, labels, issues, viewerRole }
      },
    ),
  )

/**
 * Load one issue by its board-scoped number, with the board's states and labels.
 * @requires viewer
 */
export const getIssueByNumberFn = createServerFn({ method: 'GET' })
  .inputValidator((params: unknown) =>
    z
      .object({ boardId: idSchema, number: z.number().int().min(1) })
      .parse(params),
  )
  .handler(
    requireAuth(async ({ user }, params) => {
      const projectId = await getIssueBoardProjectId(params.boardId)
      await requireServerFnRole(user.id, projectId, 'VIEWER')
      const issue = await findIssueByNumber(params.boardId, params.number)
      if (!issue) return null
      const [states, labels, viewerRole] = await Promise.all([
        listIssueStates(params.boardId),
        listIssueLabels(params.boardId),
        findEffectiveRole(user.id, projectId!),
      ])
      return { issue, states, labels, viewerRole }
    }),
  )

/**
 * Create an issue board (seeded with six states).
 * @requires editor
 */
export const createIssueBoardFn = createServerFn({ method: 'POST' })
  .inputValidator((data: unknown) => createIssueBoardSchema.parse(data))
  .handler(
    requireAuth(async ({ user }, data) => {
      await requireServerFnRole(user.id, data.projectId, 'EDITOR')
      return createIssueBoard(data)
    }),
  )

/**
 * Rename or re-file an issue board.
 * @requires editor
 */
export const updateIssueBoardFn = createServerFn({ method: 'POST' })
  .inputValidator((params: unknown) =>
    z.object({ id: idSchema, data: updateIssueBoardSchema }).parse(params),
  )
  .handler(
    requireAuth(async ({ user }, params) => {
      const projectId = await getIssueBoardProjectId(params.id)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return updateIssueBoard(params.id, params.data)
    }),
  )

/**
 * Delete an issue board and everything on it.
 * @requires editor
 */
export const deleteIssueBoardFn = createServerFn({ method: 'POST' })
  .inputValidator((boardId: unknown) => idSchema.parse(boardId))
  .handler(
    requireAuth(async ({ user }, boardId) => {
      const projectId = await getIssueBoardProjectId(boardId)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return deleteIssueBoard(boardId)
    }),
  )

/**
 * Create an issue. The creator is the signed-in user.
 * @requires editor
 */
export const createIssueFn = createServerFn({ method: 'POST' })
  .inputValidator((data: unknown) => createIssueSchema.parse(data))
  .handler(
    requireAuth(async ({ user }, data) => {
      const projectId = await getIssueBoardProjectId(data.boardId)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return createIssue(
        { ...data, source: 'user', sourceLabel: null },
        user.id,
      )
    }),
  )

/**
 * Update an issue. Pass `expectedRevision` to refuse a stale write.
 * @requires editor
 */
export const updateIssueFn = createServerFn({ method: 'POST' })
  .inputValidator((params: unknown) =>
    z.object({ id: idSchema, data: updateIssueSchema }).parse(params),
  )
  .handler(
    requireAuth(async ({ user }, params) => {
      const projectId = await getIssueProjectId(params.id)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return updateIssue(params.id, params.data)
    }),
  )

/**
 * Move several issues to one state (bulk move, drag onto a state).
 * @requires editor
 */
export const moveIssuesFn = createServerFn({ method: 'POST' })
  .inputValidator((params: unknown) =>
    z
      .object({
        boardId: idSchema,
        issueIds: z.array(idSchema).min(1).max(500),
        stateId: idSchema,
      })
      .parse(params),
  )
  .handler(
    requireAuth(async ({ user }, params) => {
      const projectId = await getIssueBoardProjectId(params.boardId)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return moveIssuesToState(params.boardId, params.issueIds, params.stateId)
    }),
  )

/**
 * Delete one issue; its sub-issues become top-level.
 * @requires editor
 */
export const deleteIssueFn = createServerFn({ method: 'POST' })
  .inputValidator((issueId: unknown) => idSchema.parse(issueId))
  .handler(
    requireAuth(async ({ user }, issueId) => {
      const projectId = await getIssueProjectId(issueId)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return deleteIssue(issueId)
    }),
  )

/**
 * Delete several issues of one board.
 * @requires editor
 */
export const deleteIssuesFn = createServerFn({ method: 'POST' })
  .inputValidator((params: unknown) =>
    z
      .object({
        boardId: idSchema,
        issueIds: z.array(idSchema).min(1).max(500),
      })
      .parse(params),
  )
  .handler(
    requireAuth(async ({ user }, params) => {
      const projectId = await getIssueBoardProjectId(params.boardId)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return { deleted: await deleteIssues(params.boardId, params.issueIds) }
    }),
  )

/**
 * Delete every issue in the board's completed state.
 * @requires editor
 */
export const clearCompletedIssuesFn = createServerFn({ method: 'POST' })
  .inputValidator((boardId: unknown) => idSchema.parse(boardId))
  .handler(
    requireAuth(async ({ user }, boardId) => {
      const projectId = await getIssueBoardProjectId(boardId)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return { deleted: await clearCompletedIssues(boardId) }
    }),
  )

/**
 * Read one issue by id (used after a push event names changed ids).
 * @requires viewer
 */
export const getIssueFn = createServerFn({ method: 'GET' })
  .inputValidator((issueId: unknown) => idSchema.parse(issueId))
  .handler(
    requireAuth(async ({ user }, issueId) => {
      const projectId = await getIssueProjectId(issueId)
      await requireServerFnRole(user.id, projectId, 'VIEWER')
      return findIssueById(issueId)
    }),
  )

/**
 * Create a workflow state on a board.
 * @requires editor
 */
export const createIssueStateFn = createServerFn({ method: 'POST' })
  .inputValidator((data: unknown) => createIssueStateSchema.parse(data))
  .handler(
    requireAuth(async ({ user }, data) => {
      const projectId = await getIssueBoardProjectId(data.boardId)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return createIssueState(data)
    }),
  )

/**
 * Rename, recolour, or set the default/completed flag of a state.
 * @requires editor
 */
export const updateIssueStateFn = createServerFn({ method: 'POST' })
  .inputValidator((params: unknown) =>
    z.object({ id: idSchema, data: updateIssueStateSchema }).parse(params),
  )
  .handler(
    requireAuth(async ({ user }, params) => {
      const projectId = await getIssueStateProjectId(params.id)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return updateIssueState(params.id, params.data)
    }),
  )

/**
 * Move a state up or down one place.
 * @requires editor
 */
export const moveIssueStateFn = createServerFn({ method: 'POST' })
  .inputValidator((params: unknown) =>
    z.object({ id: idSchema, direction: z.enum(['up', 'down']) }).parse(params),
  )
  .handler(
    requireAuth(async ({ user }, params) => {
      const projectId = await getIssueStateProjectId(params.id)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return moveIssueState(params.id, params.direction)
    }),
  )

/**
 * How many issues sit in a state (shown before a delete).
 * @requires viewer
 */
export const getIssueStateUsageFn = createServerFn({ method: 'GET' })
  .inputValidator((stateId: unknown) => idSchema.parse(stateId))
  .handler(
    requireAuth(async ({ user }, stateId) => {
      const projectId = await getIssueStateProjectId(stateId)
      await requireServerFnRole(user.id, projectId, 'VIEWER')
      return { issues: await countIssuesInState(stateId) }
    }),
  )

/**
 * Delete a state, moving its issues to `reassignTo` first.
 * @requires editor
 */
export const deleteIssueStateFn = createServerFn({ method: 'POST' })
  .inputValidator((params: unknown) =>
    z.object({ id: idSchema, reassignTo: idSchema.optional() }).parse(params),
  )
  .handler(
    requireAuth(async ({ user }, params) => {
      const projectId = await getIssueStateProjectId(params.id)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return deleteIssueState(params.id, params.reassignTo)
    }),
  )

/**
 * Create a label on a board.
 * @requires editor
 */
export const createIssueLabelFn = createServerFn({ method: 'POST' })
  .inputValidator((data: unknown) => createIssueLabelSchema.parse(data))
  .handler(
    requireAuth(async ({ user }, data) => {
      const projectId = await getIssueBoardProjectId(data.boardId)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return createIssueLabel(data)
    }),
  )

/**
 * Rename or recolour a label.
 * @requires editor
 */
export const updateIssueLabelFn = createServerFn({ method: 'POST' })
  .inputValidator((params: unknown) =>
    z.object({ id: idSchema, data: updateIssueLabelSchema }).parse(params),
  )
  .handler(
    requireAuth(async ({ user }, params) => {
      const projectId = await getIssueLabelProjectId(params.id)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return updateIssueLabel(params.id, params.data)
    }),
  )

/**
 * How many issues carry a label (shown before a delete).
 * @requires viewer
 */
export const getIssueLabelUsageFn = createServerFn({ method: 'GET' })
  .inputValidator((labelId: unknown) => idSchema.parse(labelId))
  .handler(
    requireAuth(async ({ user }, labelId) => {
      const projectId = await getIssueLabelProjectId(labelId)
      await requireServerFnRole(user.id, projectId, 'VIEWER')
      return { issues: await countIssuesWithLabel(labelId) }
    }),
  )

/**
 * Delete a label, optionally handing its issues to another label.
 * @requires editor
 */
export const deleteIssueLabelFn = createServerFn({ method: 'POST' })
  .inputValidator((params: unknown) =>
    z.object({ id: idSchema, reassignTo: idSchema.optional() }).parse(params),
  )
  .handler(
    requireAuth(async ({ user }, params) => {
      const projectId = await getIssueLabelProjectId(params.id)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return deleteIssueLabel(params.id, params.reassignTo)
    }),
  )

/**
 * Files attached to an issue (the strip on the detail page).
 * @requires viewer
 */
export const listIssueAttachmentsFn = createServerFn({ method: 'GET' })
  .inputValidator((issueId: unknown) => idSchema.parse(issueId))
  .handler(
    requireAuth(
      async ({ user }, issueId): Promise<Array<IssueAttachmentRecord>> => {
        const projectId = await getIssueProjectId(issueId)
        await requireServerFnRole(user.id, projectId, 'VIEWER')
        return listIssueAttachments(issueId)
      },
    ),
  )

/**
 * Remove an attachment; its file goes too when no other row uses it.
 * @requires editor
 */
export const deleteIssueAttachmentFn = createServerFn({ method: 'POST' })
  .inputValidator((attachmentId: unknown) => idSchema.parse(attachmentId))
  .handler(
    requireAuth(async ({ user }, attachmentId) => {
      const projectId = await getIssueAttachmentProjectId(attachmentId)
      await requireServerFnRole(user.id, projectId, 'EDITOR')
      return deleteIssueAttachment(attachmentId)
    }),
  )
