// src/components/issues/quick-menu-config.ts
// What each single-key quick menu offers and does, shared by the list page and
// the detail page. Every write recomputes from the stored issue and carries its
// revision (updateIssueFrom), so two rapid picks cannot drop each other.

import type {
  QuickMenuItem,
  QuickMenuKind,
  QuickMenuProps,
} from './IssueQuickMenu'
import type { IssueBoardActions } from '@/hooks/use-issue-board-actions'
import type {
  IssueLabelRecord,
  IssueRecord,
  IssueStateRecord,
} from '@/data/models'
import {
  ISSUE_PRIORITY_LABELS,
  isRealIsoDate,
  isoPlusDays,
  linkableChildren,
  linkableParents,
} from '@/lib/issue-board/list-model'

export type QuickMenuConfig = Omit<QuickMenuProps, 'anchor' | 'onClose'>

function formatDay(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  })
}

function issueItem(
  issue: IssueRecord,
  codeOf: (number: number) => string,
): QuickMenuItem {
  return { value: issue.id, label: `${codeOf(issue.number)} ${issue.title}` }
}

export function buildQuickMenuConfig(args: {
  kind: QuickMenuKind
  issue: IssueRecord
  /** Every issue on the board, for the link and parent pickers. */
  issues: ReadonlyArray<IssueRecord>
  states: ReadonlyArray<IssueStateRecord>
  labels: ReadonlyArray<IssueLabelRecord>
  actions: IssueBoardActions
  /** Renders an issue number of this board as its code (SIP-01). */
  codeOf: (number: number) => string
}): QuickMenuConfig {
  const { kind, issue, issues, states, labels, actions, codeOf } = args

  if (kind === 'state') {
    return {
      heading: 'Move to state',
      placeholder: 'Change state to...',
      items: [...states]
        .sort((a, b) => a.position - b.position)
        .map<QuickMenuItem>((s) => ({
          value: s.id,
          label: s.label,
          color: s.color,
          current: s.id === issue.state.id,
        })),
      onPick: (value: string) => void actions.moveIssues([issue.id], value),
    }
  }

  if (kind === 'priority') {
    return {
      heading: 'Set priority',
      placeholder: 'Set priority to...',
      items: ISSUE_PRIORITY_LABELS.map<QuickMenuItem>((label, value) => ({
        value: String(value),
        label,
        current: value === issue.priority,
      })),
      onPick: (value: string) =>
        void actions.updateIssueFrom(issue.id, () => ({
          priority: Number(value),
        })),
    }
  }

  if (kind === 'due') {
    const items: Array<QuickMenuItem> = [
      { label: 'Today', iso: isoPlusDays(0) },
      { label: 'Tomorrow', iso: isoPlusDays(1) },
      { label: 'Next week', iso: isoPlusDays(7) },
    ].map(({ label, iso }) => ({
      value: iso,
      label,
      hint: formatDay(iso),
      current: issue.dueDate === iso,
    }))
    items.push({
      value: '',
      label: 'No due date',
      current: issue.dueDate === null,
    })
    return {
      heading: 'Set due date',
      placeholder: 'Or type YYYY-MM-DD',
      items,
      acceptQuery: (query: string): QuickMenuItem | null =>
        isRealIsoDate(query)
          ? { value: query, label: query, hint: formatDay(query) }
          : null,
      onPick: (value: string) =>
        void actions.updateIssueFrom(issue.id, () => ({
          dueDate: value.length > 0 ? value : null,
        })),
    }
  }

  if (kind === 'link') {
    // Pick an existing issue to file under this one.
    return {
      heading: `Link a sub-issue to ${codeOf(issue.number)}`,
      placeholder: 'Find an issue to link...',
      items: linkableChildren(issues, issue.id).map((i) =>
        issueItem(i, codeOf),
      ),
      onPick: (value: string) =>
        void actions.updateIssueFrom(value, () => ({ parentId: issue.id })),
    }
  }

  if (kind === 'parent') {
    return {
      heading: `Set the parent of ${codeOf(issue.number)}`,
      placeholder: 'Find the parent issue...',
      items: linkableParents(issues, issue.id).map((i) => issueItem(i, codeOf)),
      onPick: (value: string) =>
        void actions.updateIssueFrom(issue.id, () => ({ parentId: value })),
    }
  }

  const attached = new Set(issue.labels.map((l) => l.id))
  return {
    heading: 'Toggle labels',
    placeholder: 'Filter, or name a new one',
    multi: true,
    items: labels.map<QuickMenuItem>((l) => ({
      value: l.id,
      label: l.name,
      color: l.color,
      current: attached.has(l.id),
    })),
    // Typing an unlisted name creates the label and attaches it in one step.
    acceptQuery: (query: string): QuickMenuItem | null => ({
      value: `new:${query}`,
      label: `Create "${query}"`,
      hint: 'New',
    }),
    onPick: (value: string) => {
      if (value.startsWith('new:')) {
        void actions.createLabel(value.slice(4)).then((created) => {
          if (!created) return
          const labelId = created.id
          void actions.updateIssueFrom(issue.id, (fresh) => {
            const ids = fresh.labels.map((l) => l.id)
            return { labelIds: ids.includes(labelId) ? ids : [...ids, labelId] }
          })
        })
        return
      }
      void actions.updateIssueFrom(issue.id, (fresh) => {
        const ids = fresh.labels.map((l) => l.id)
        return {
          labelIds: ids.includes(value)
            ? ids.filter((id) => id !== value)
            : [...ids, value],
        }
      })
    },
  }
}
