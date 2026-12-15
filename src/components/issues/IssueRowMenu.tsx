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
  return (
    <ContextMenuContent
      className="w-56"
      // The quick menus take focus themselves; do not hand it back to the row.
      onCloseAutoFocus={(e) => e.preventDefault()}
      aria-label={`Actions for ${issue.title}`}
    >
      <ContextMenuItem onSelect={props.onOpen}>
        Open
        <ContextMenuShortcut>Enter</ContextMenuShortcut>
      </ContextMenuItem>

      <ContextMenuSeparator />
      <ContextMenuLabel className="text-xs text-muted-foreground">
        Copy
      </ContextMenuLabel>
      <ContextMenuItem onSelect={props.onCopyId}>
        Copy {codeOf(issue.number)}
        <ContextMenuShortcut>{MOD}+C</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem onSelect={props.onCopyPrompt}>
        Copy agent prompt
        <ContextMenuShortcut>Shift+C</ContextMenuShortcut>
      </ContextMenuItem>

      <ContextMenuSeparator />
      <ContextMenuLabel className="text-xs text-muted-foreground">
        Properties
      </ContextMenuLabel>
      <ContextMenuItem onSelect={() => props.onQuickMenu('priority')}>
        Priority...
        <ContextMenuShortcut>P</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => props.onQuickMenu('due')}>
        Due date...
        <ContextMenuShortcut>D</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => props.onQuickMenu('label')}>
        Labels...
        <ContextMenuShortcut>T</ContextMenuShortcut>
      </ContextMenuItem>

      <ContextMenuSeparator />
      <ContextMenuLabel className="text-xs text-muted-foreground">
        Nesting
      </ContextMenuLabel>
      <ContextMenuItem onSelect={props.onAddSubIssue}>
        Add sub-issue
        <ContextMenuShortcut>{MOD}+Shift+O</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => props.onQuickMenu('link')}>
        Link a sub-issue...
        <ContextMenuShortcut>L</ContextMenuShortcut>
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => props.onQuickMenu('parent')}>
        Set parent...
        <ContextMenuShortcut>Shift+L</ContextMenuShortcut>
      </ContextMenuItem>
      {issue.parentId !== null && (
        <ContextMenuItem onSelect={props.onClearParent}>
          Remove from parent
        </ContextMenuItem>
      )}

      <ContextMenuSeparator />
      <ContextMenuSub>
        <ContextMenuSubTrigger>
          Move to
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
        Delete
      </ContextMenuItem>
    </ContextMenuContent>
  )
}
