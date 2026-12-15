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
import {
  clearCompletedIssuesFn,
  createIssueFn,
  createIssueLabelFn,
  createIssueStateFn,
  deleteIssueFn,
  deleteIssueLabelFn,
  deleteIssueStateFn,
  deleteIssuesFn,
  getIssueLabelUsageFn,
  getIssueStateUsageFn,
  moveIssueStateFn,
  moveIssuesFn,
  updateIssueFn,
  updateIssueLabelFn,
  updateIssueStateFn,
} from '@/lib/issue-board/server-functions'
import { isUnauthorizedError } from '@/lib/auth/errors'

type IssuePatch = UpdateIssue
type NewIssue = Omit<CreateIssue, 'boardId'>
type IssueColor = UpdateIssueState['color']

export function useIssueBoardActions(boardId: string) {
  const queryClient = useQueryClient()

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
          toast.error('Your session expired. Please sign in again.')
          return undefined
        }
        await refetch()
        return result as Exclude<T, AuthErrorResponse>
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Update failed')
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
        toast.error(error instanceof Error ? error.message : 'Load failed')
        return undefined
      }
    }

    return {
      createIssue: (data: NewIssue) =>
        run(() => createIssueFn({ data: { ...data, boardId } })),
      updateIssue: (id: string, data: IssuePatch) =>
        run(() => updateIssueFn({ data: { id, data } })),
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
  }, [boardId, queryClient])
}

export type IssueBoardActions = ReturnType<typeof useIssueBoardActions>
