// src/components/issues/IssueRowMenu.tsx
// The right-click menu of one issue row. Items that need filtering or free
// text (priority, due date, labels) hand off to the single-key quick menus;
// the rest act directly.

import { useIssueCode } from './issue-code-context'
import type { IssueRecord, IssueStateRecord } from '@/data/models'
import type { QuickMenuKind } from './IssueQuickMenu'
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from '@/components/ui/context-menu'
import { useT } from '@/lib/i18n/use-t'

const MOD =
  typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac')
    ? '⌘'
    : 'Ctrl'

export interface IssueRowMenuProps {
  issue: IssueRecord
  states: Array<IssueStateRecord>
  onOpen: () => void
  onQuickMenu: (kind: QuickMenuKind) => void
  onCopyId: () => void
  onCopyPrompt: () => void
  onAddSubIssue: () => void
  onClearParent: () => void
  onSetState: (stateId: string) => void
  onDelete: () => void
}

export function IssueRowMenu(props: IssueRowMenuProps) {
  const { issue, states } = props
  const codeOf = useIssueCode()
  const t = useT()
  return (
    <ContextMenuContent
      className="w-56"
      // The quick menus take focus themselves; do not hand it back to the row.
      onCloseAutoFocus={(e) => e.preventDefault()}
      aria-label={t('issues.rowMenu.actionsFor', { title: issue.title })}
    >
      <ContextMenuItem onSelect={props.onOpen}>
        {t('issues.rowMenu.open')}
        <ContextMenuShortcut>Enter</ContextMenuShortcut>
      </ContextMenuItem>

      <ContextMenuSeparator />
      <ContextMenuLabel className="text-xs text-muted-foreground">
        {t('issues.rowMenu.copy')}
      </ContextMenuLabel>
      <ContextMenuItem onSelect={props.onCopyId}>
        {t('issues.rowMenu.copyCode', { code: codeOf(issue.number) })}
        <ContextMenuShortcut>{MOD}+C</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem onSelect={props.onCopyPrompt}>
        {t('issues.rowMenu.copyPrompt')}
        <ContextMenuShortcut>Shift+C</ContextMenuShortcut>
      </ContextMenuItem>

      <ContextMenuSeparator />
      <ContextMenuLabel className="text-xs text-muted-foreground">
        {t('issues.rowMenu.properties')}
      </ContextMenuLabel>
      <ContextMenuItem onSelect={() => props.onQuickMenu('priority')}>
        {t('issues.rowMenu.priority')}
        <ContextMenuShortcut>P</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => props.onQuickMenu('due')}>
        {t('issues.rowMenu.due')}
        <ContextMenuShortcut>D</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => props.onQuickMenu('label')}>
        {t('issues.rowMenu.labels')}
        <ContextMenuShortcut>T</ContextMenuShortcut>
      </ContextMenuItem>

      <ContextMenuSeparator />
      <ContextMenuLabel className="text-xs text-muted-foreground">
        {t('issues.rowMenu.nesting')}
      </ContextMenuLabel>
      <ContextMenuItem onSelect={props.onAddSubIssue}>
        {t('issues.rowMenu.addSubIssue')}
        <ContextMenuShortcut>{MOD}+Shift+O</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => props.onQuickMenu('link')}>
        {t('issues.rowMenu.linkSubIssue')}
        <ContextMenuShortcut>L</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => props.onQuickMenu('parent')}>
        {t('issues.rowMenu.setParent')}
        <ContextMenuShortcut>Shift+L</ContextMenuShortcut>
      </ContextMenuItem>
      {issue.parentId !== null && (
        <ContextMenuItem onSelect={props.onClearParent}>
          {t('issues.rowMenu.removeParent')}
        </ContextMenuItem>
      )}

      <ContextMenuSeparator />
      <ContextMenuSub>
        <ContextMenuSubTrigger>
          {t('issues.rowMenu.moveTo')}
          <ContextMenuShortcut className="mr-4">S</ContextMenuShortcut>
        </ContextMenuSubTrigger>
        <ContextMenuSubContent>
          {states.map((s) => (
            <ContextMenuItem
              key={s.id}
              disabled={s.id === issue.state.id}
              onSelect={() => props.onSetState(s.id)}
            >
              <span
                className="h-2.5 w-2.5 rounded-full"
                style={{ background: s.color }}
                aria-hidden="true"
              />
              {s.label}
            </ContextMenuItem>
          ))}
        </ContextMenuSubContent>
      </ContextMenuSub>

      <ContextMenuSeparator />
      <ContextMenuItem variant="destructive" onSelect={props.onDelete}>
        {t('common.delete')}
      </ContextMenuItem>
    </ContextMenuContent>
  )
}
