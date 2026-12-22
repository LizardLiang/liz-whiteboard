// src/hooks/use-issue-board-actions.ts
// Every write the issue board UI makes, as plain async functions. Each one
// calls its server function, then refetches the board page so the list shows
// what the server stored. A failure shows a toast and rethrows nothing: the
// caller's UI simply stays on the stored state.

import { useMemo } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import type { CreateIssue, UpdateIssue, UpdateIssueState } from '@/data/schema'
import type { AuthErrorResponse } from '@/lib/auth/errors'
import type { IssueRecord } from '@/data/models'
import {
  clearCompletedIssuesFn,
  createIssueFn,
  createIssueLabelFn,
  createIssueStateFn,
  deleteIssueFn,
  deleteIssueLabelFn,
  deleteIssueStateFn,
  deleteIssuesFn,
  getIssueFn,
  getIssueLabelUsageFn,
  getIssueStateUsageFn,
  moveIssueStateFn,
  moveIssuesFn,
  updateIssueBoardFn,
  updateIssueFn,
  updateIssueLabelFn,
  updateIssueStateFn,
} from '@/lib/issue-board/server-functions'
import { isUnauthorizedError } from '@/lib/auth/errors'
import { useT } from '@/lib/i18n/use-t'
import { tError } from '@/lib/i18n/t-error'
import { isConflictMessage, updateWithRevision } from '@/lib/issue-board/mutate'

type IssuePatch = UpdateIssue
type NewIssue = Omit<CreateIssue, 'boardId'>
type IssueColor = UpdateIssueState['color']

export function useIssueBoardActions(boardId: string) {
  const queryClient = useQueryClient()
  const t = useT()

  return useMemo(() => {
    const refetch = () =>
      queryClient.invalidateQueries({ queryKey: ['issue-board', boardId] })

    /** Run a write; on failure toast and resolve undefined. */
    async function run<T>(
      write: () => Promise<T>,
    ): Promise<Exclude<T, AuthErrorResponse> | undefined> {
      try {
        const result = await write()
        if (isUnauthorizedError(result)) {
          toast.error(t('errors.sessionExpired'))
          return undefined
        }
        await refetch()
        return result as Exclude<T, AuthErrorResponse>
      } catch (error) {
        toast.error(
          isConflictMessage(error)
            ? t('issues.actions.conflict')
            : error instanceof Error
              ? tError(t, error)
              : t('issues.actions.updateFailed'),
        )
        await refetch()
        return undefined
      }
    }

    /** A read that needs no refetch (usage counts). */
    async function read<T>(
      load: () => Promise<T>,
    ): Promise<Exclude<T, AuthErrorResponse> | undefined> {
      try {
        const result = await load()
        return isUnauthorizedError(result)
          ? undefined
          : (result as Exclude<T, AuthErrorResponse>)
      } catch (error) {
        toast.error(
          error instanceof Error
            ? tError(t, error)
            : t('issues.actions.loadFailed'),
        )
        return undefined
      }
    }

    return {
      /** Rename the board's key; every displayed code follows on the refetch. */
      updateBoardKey: (key: string) =>
        run(() => updateIssueBoardFn({ data: { id: boardId, data: { key } } })),
      createIssue: (data: NewIssue) =>
        run(() => createIssueFn({ data: { ...data, boardId } })),
      updateIssue: (id: string, data: IssuePatch) =>
        run(() => updateIssueFn({ data: { id, data } })),
      /**
       * Write a field of an issue computed from its STORED state: reads the
       * issue, builds the patch from it, and sends it with the revision it
       * read. A concurrent write bumps the revision, so this re-reads and
       * re-applies instead of overwriting what the other write changed.
       */
      updateIssueFrom: (
        id: string,
        build: (fresh: IssueRecord) => IssuePatch,
      ) =>
        run(() =>
          updateWithRevision({
            read: async () => {
              const fresh = await getIssueFn({ data: id })
              if (isUnauthorizedError(fresh)) throw new Error('Session expired')
              if (!fresh) throw new Error('Issue not found')
              return fresh
            },
            build,
            write: (patch, expectedRevision) =>
              updateIssueFn({
                data: { id, data: { ...patch, expectedRevision } },
              }),
          }),
        ),
      moveIssues: (issueIds: Array<string>, stateId: string) =>
        run(() => moveIssuesFn({ data: { boardId, issueIds, stateId } })),
      deleteIssue: (id: string) => run(() => deleteIssueFn({ data: id })),
      deleteIssues: (issueIds: Array<string>) =>
        run(() => deleteIssuesFn({ data: { boardId, issueIds } })),
      clearCompleted: () =>
        run(() => clearCompletedIssuesFn({ data: boardId })),

      createState: (label: string, color?: string) =>
        run(() =>
          createIssueStateFn({
            data: {
              boardId,
              label,
              color: color as IssueColor,
            },
          }),
        ),
      updateState: (id: string, data: UpdateIssueState) =>
        run(() => updateIssueStateFn({ data: { id, data } })),
      moveState: (id: string, direction: 'up' | 'down') =>
        run(() => moveIssueStateFn({ data: { id, direction } })),
      deleteState: (id: string, reassignTo?: string) =>
        run(() => deleteIssueStateFn({ data: { id, reassignTo } })),
      stateUsage: (id: string) =>
        read(() => getIssueStateUsageFn({ data: id })),

      createLabel: (name: string, color?: string) =>
        run(() =>
          createIssueLabelFn({
            data: { boardId, name, color: color as IssueColor },
          }),
        ),
      updateLabel: (id: string, data: { name?: string; color?: string }) =>
        run(() =>
          updateIssueLabelFn({
            data: {
              id,
              data: {
                name: data.name,
                color: data.color as IssueColor,
              },
            },
          }),
        ),
      deleteLabel: (id: string, reassignTo?: string) =>
        run(() => deleteIssueLabelFn({ data: { id, reassignTo } })),
      labelUsage: (id: string) =>
        read(() => getIssueLabelUsageFn({ data: id })),
    }
  }, [boardId, queryClient, t])
}

export type IssueBoardActions = ReturnType<typeof useIssueBoardActions>
