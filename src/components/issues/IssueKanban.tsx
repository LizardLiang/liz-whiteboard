// src/components/issues/IssueKanban.tsx
// The kanban view of an issue board: one column per state in position order,
// a card per issue, drag a card onto a column to change its state. It renders
// the same filtered groups as the list and reports a move through the same
// `onMove` the list uses; the page owns all state and the single move mutation.

import { createPortal } from 'react-dom'
import {
  DndContext,
  DragOverlay,
  MeasuringStrategy,
  pointerWithin,
  useDraggable,
  useDroppable,
} from '@dnd-kit/core'
import { Plus } from 'lucide-react'
import {
  LabelChip,
  PriorityIcon,
  StateDot,
  SubProgressRing,
} from './issue-visuals'
import { useIssueDrag } from './use-issue-drag'
import { useIssueCode } from './issue-code-context'
import type { ReactNode } from 'react'
import type { IssueRecord } from '@/data/models'
import type { IssueGroup } from '@/lib/issue-board/list-model'
import { formatDay, isOverdue, stateDropId } from '@/lib/issue-board/list-model'
import { useToday } from '@/hooks/use-today'
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu'
import { cn } from '@/lib/utils'
import { useI18n } from '@/lib/i18n/use-t'

interface CardProps {
  issue: IssueRecord
  today: string
  focused: boolean
  dragging: boolean
  canEdit: boolean
  onOpen: (issue: IssueRecord) => void
  onPointAt: (id: string) => void
  wasJustDragged: () => boolean
  renderMenu: (issue: IssueRecord) => ReactNode
}

function IssueCard(props: CardProps) {
  const codeOf = useIssueCode()
  const { t, locale } = useI18n()
  const { issue, today, focused, dragging, canEdit } = props
  const { attributes, listeners, setNodeRef } = useDraggable({
    id: issue.id,
    disabled: !canEdit,
  })
  const overdue = isOverdue(issue, today)

  return (
    <li
      ref={setNodeRef}
      data-issue-row={issue.id}
      data-testid="issue-card"
      data-focused={focused}
    >
      <ContextMenu
        onOpenChange={(open) => {
          if (open) props.onPointAt(issue.id)
        }}
      >
        <ContextMenuTrigger asChild>
          <button
            type="button"
            className={cn(
              'flex w-full flex-col gap-1.5 rounded-md border bg-background p-2 text-left text-sm shadow-xs outline-none hover:bg-accent/50',
              focused && 'ring-2 ring-ring ring-inset',
              dragging && 'opacity-40',
            )}
            {...attributes}
            {...listeners}
            onClick={() => {
              if (props.wasJustDragged()) return
              props.onOpen(issue)
            }}
            aria-label={t('issues.list.open', {
              code: codeOf(issue.number),
              title: issue.title,
            })}
          >
            <span className="flex items-center gap-2">
              <PriorityIcon priority={issue.priority} />
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                {codeOf(issue.number)}
              </span>
              <span className="flex-1" />
              {issue.childCount > 0 && (
                <span
                  className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
                  title={t(
                    issue.childCount === 1
                      ? 'issues.list.progressOne'
                      : 'issues.list.progressOther',
                    {
                      done: issue.completedChildCount,
                      total: issue.childCount,
                    },
                  )}
                >
                  <SubProgressRing
                    done={issue.completedChildCount}
                    total={issue.childCount}
                  />
                  {issue.completedChildCount}/{issue.childCount}
                </span>
              )}
            </span>
            <span
              className={cn(
                'line-clamp-2 break-words',
                issue.state.isCompleted && 'text-muted-foreground line-through',
              )}
            >
              {issue.title}
            </span>
            {(issue.labels.length > 0 || issue.dueDate !== null) && (
              <span className="flex flex-wrap items-center gap-1">
                {issue.labels.map((label) => (
                  <LabelChip key={label.id} label={label} />
                ))}
                {issue.dueDate !== null && (
                  <span
                    className={cn(
                      'ml-auto text-xs tabular-nums',
                      overdue
                        ? 'font-medium text-destructive'
                        : 'text-muted-foreground',
                    )}
                    data-overdue={overdue}
                  >
                    {formatDay(issue.dueDate, locale)}
                  </span>
                )}
              </span>
            )}
          </button>
        </ContextMenuTrigger>
        {canEdit && props.renderMenu(issue)}
      </ContextMenu>
    </li>
  )
}

interface ColumnProps {
  group: IssueGroup
  today: string
  dragActive: boolean
  draggingIds: ReadonlySet<string>
  focusedId: string | null
  canEdit: boolean
  onAdd: (stateId: string) => void
  onOpen: (issue: IssueRecord) => void
  onPointAt: (id: string) => void
  wasJustDragged: () => boolean
  renderMenu: (issue: IssueRecord) => ReactNode
}

function KanbanColumn(props: ColumnProps) {
  const { t } = useI18n()
  const { group, dragActive, draggingIds, focusedId } = props
  const { state, items } = group
  const { setNodeRef, isOver } = useDroppable({ id: stateDropId(state.id) })

  return (
    <section
      ref={setNodeRef}
      data-testid="issue-kanban-column"
      data-state-id={state.id}
      className={cn(
        'flex max-h-full w-72 shrink-0 flex-col rounded-lg border bg-card',
        dragActive && isOver && 'border-primary bg-accent/40',
      )}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <StateDot state={state} />
        <span
          className="truncate text-sm font-medium"
          data-testid="issue-kanban-column-title"
        >
          {state.label}
        </span>
        <span
          className="text-xs tabular-nums text-muted-foreground"
          data-testid="issue-kanban-count"
        >
          {items.length}
        </span>
        <span className="flex-1" />
        {props.canEdit && (
          <button
            type="button"
            className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-accent"
            onClick={() => props.onAdd(state.id)}
            aria-label={t('issues.list.addTo', { name: state.label })}
          >
            <Plus className="h-4 w-4" />
          </button>
        )}
      </div>
      <ul className="flex min-h-16 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
        {items.map((issue) => (
          <IssueCard
            key={issue.id}
            issue={issue}
            today={props.today}
            focused={focusedId === issue.id}
            dragging={draggingIds.has(issue.id)}
            canEdit={props.canEdit}
            onOpen={props.onOpen}
            onPointAt={props.onPointAt}
            wasJustDragged={props.wasJustDragged}
            renderMenu={props.renderMenu}
          />
        ))}
      </ul>
    </section>
  )
}

export interface IssueKanbanProps {
  groups: Array<IssueGroup>
  issues: Array<IssueRecord>
  selected: ReadonlySet<string>
  focusedId: string | null
  canEdit: boolean
  onAdd: (stateId: string) => void
  onOpen: (issue: IssueRecord) => void
  onPointAt: (id: string) => void
  onMove: (issueIds: Array<string>, stateId: string) => void
  renderMenu: (issue: IssueRecord) => ReactNode
}

export function IssueKanban(props: IssueKanbanProps) {
  const { groups, issues, selected, canEdit } = props
  const today = useToday()
  const { sensors, dragging, draggingIds, wasJustDragged, handlers } =
    useIssueDrag({ issues, selected, onMove: props.onMove })

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={pointerWithin}
      measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
      {...handlers}
    >
      <div className="flex h-full items-start gap-3 overflow-x-auto pb-2">
        {groups.map((group) => (
          <KanbanColumn
            key={group.state.id}
            group={group}
            today={today}
            dragActive={dragging !== null}
            draggingIds={draggingIds}
            focusedId={props.focusedId}
            canEdit={canEdit}
            onAdd={props.onAdd}
            onOpen={props.onOpen}
            onPointAt={props.onPointAt}
            wasJustDragged={wasJustDragged}
            renderMenu={props.renderMenu}
          />
        ))}
      </div>
      {createPortal(
        <DragOverlay dropAnimation={null}>
          {dragging !== null && (
            <div className="flex items-center gap-2 rounded-md border bg-popover px-3 py-1.5 text-sm shadow-md">
              <StateDot state={dragging.issue.state} />
              <span className="max-w-64 truncate">{dragging.issue.title}</span>
              {dragging.ids.length > 1 && (
                <span className="text-xs text-muted-foreground">
                  +{dragging.ids.length - 1}
                </span>
              )}
            </div>
          )}
        </DragOverlay>,
        document.body,
      )}
    </DndContext>
  )
}
