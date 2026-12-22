// src/components/issues/quick-menu-config.ts
// What each single-key quick menu offers and does, shared by the list page and
// the detail page. Every write recomputes from the stored issue and carries its
// revision (updateIssueFrom), so two rapid picks cannot drop each other.

import { priorityText } from './issue-text'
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
import type { TFunction } from '@/lib/i18n/translate'
import {
  ISSUE_PRIORITY_LABELS,
  formatDay,
  isRealIsoDate,
  isoPlusDays,
  linkableChildren,
  linkableParents,
} from '@/lib/issue-board/list-model'

export type QuickMenuConfig = Omit<QuickMenuProps, 'anchor' | 'onClose'>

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
  t: TFunction
  locale: string
}): QuickMenuConfig {
  const { kind, issue, issues, states, labels, actions, codeOf, t, locale } =
    args

  if (kind === 'state') {
    return {
      heading: t('issues.quick.moveToState'),
      placeholder: t('issues.quick.changeStateTo'),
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
      heading: t('issues.quick.setPriority'),
      placeholder: t('issues.quick.setPriorityTo'),
      items: ISSUE_PRIORITY_LABELS.map<QuickMenuItem>((_, value) => ({
        value: String(value),
        label: priorityText(t, value),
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
      { label: t('issues.quick.today'), iso: isoPlusDays(0) },
      { label: t('issues.quick.tomorrow'), iso: isoPlusDays(1) },
      { label: t('issues.quick.nextWeek'), iso: isoPlusDays(7) },
    ].map(({ label, iso }) => ({
      value: iso,
      label,
      hint: formatDay(iso, locale),
      current: issue.dueDate === iso,
    }))
    items.push({
      value: '',
      label: t('issues.quick.noDueDate'),
      current: issue.dueDate === null,
    })
    return {
      heading: t('issues.quick.setDueDate'),
      placeholder: t('issues.quick.typeDate'),
      items,
      acceptQuery: (query: string): QuickMenuItem | null =>
        isRealIsoDate(query)
          ? { value: query, label: query, hint: formatDay(query, locale) }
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
      heading: t('issues.quick.linkHeading', { code: codeOf(issue.number) }),
      placeholder: t('issues.quick.linkPlaceholder'),
      items: linkableChildren(issues, issue.id).map((i) =>
        issueItem(i, codeOf),
      ),
      onPick: (value: string) =>
        void actions.updateIssueFrom(value, () => ({ parentId: issue.id })),
    }
  }

  if (kind === 'parent') {
    return {
      heading: t('issues.quick.parentHeading', { code: codeOf(issue.number) }),
      placeholder: t('issues.quick.parentPlaceholder'),
      items: linkableParents(issues, issue.id).map((i) => issueItem(i, codeOf)),
      onPick: (value: string) =>
        void actions.updateIssueFrom(issue.id, () => ({ parentId: value })),
    }
  }

  const attached = new Set(issue.labels.map((l) => l.id))
  return {
    heading: t('issues.quick.toggleLabels'),
    placeholder: t('issues.quick.labelPlaceholder'),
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
      label: t('issues.quick.createLabel', { name: query }),
      hint: t('issues.quick.newHint'),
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
