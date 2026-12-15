// src/components/issues/copy.ts
// Clipboard helpers shared by the list page and the detail page.

import { toast } from 'sonner'
import type { IssueRecord } from '@/data/models'
import { formatIssueAgentPrompt } from '@/lib/issue-board/clipboard'

export async function writeClipboard(
  text: string,
  what: string,
): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(`Copied ${what}`)
  } catch {
    toast.error('Copy failed')
  }
}

/** The "Copy agent prompt" text of one issue: its parent and direct sub-issues included. */
export function agentPromptFor(
  issue: IssueRecord,
  issues: ReadonlyArray<IssueRecord>,
  boardId: string,
  codeOf: (number: number) => string,
): string {
  const parent =
    issue.parentId !== null && issue.parentNumber !== null
      ? { code: codeOf(issue.parentNumber), title: issue.parentTitle ?? '' }
      : null
  const children = issues
    .filter((i) => i.parentId === issue.id)
    .map((i) => ({
      code: codeOf(i.number),
      title: i.title,
      stateLabel: i.state.label,
      isCompleted: i.state.isCompleted,
    }))
  return formatIssueAgentPrompt(
    {
      id: issue.id,
      code: codeOf(issue.number),
      title: issue.title,
      notes: issue.notes,
    },
    boardId,
    parent,
    children,
  )
}
