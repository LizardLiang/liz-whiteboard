// src/components/issues/IssueList.tsx
// The grouped issue list: one collapsible section per state, rows with a
// checkbox, drag-to-move onto a state section, and a right-click menu per row.
// The page owns all state; this component renders it and reports intent.

import { useCallback, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  DndContext,
  DragOverlay,
  MeasuringStrategy,
  PointerSensor,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import { ChevronRight, Plus } from 'lucide-react'
import {
  CreatorAvatar,
  LabelChip,
  PriorityIcon,
  SourceIcon,
  StateDot,
  SubProgressRing,
} from './issue-visuals'
import type { DragEndEvent, DragOverEvent, DragStartEvent } from '@dnd-kit/core'
import type { ReactNode } from 'react'
import type { IssueRecord } from '@/data/models'
import type { IssueGroup } from '@/lib/issue-board/list-model'
import {
  droppedStateId,
  isOverdue,
  issuesToMove,
  stateDropId,
} from '@/lib/issue-board/list-model'
import { useToday } from '@/hooks/use-today'
import { Checkbox } from '@/components/ui/checkbox'
import { ContextMenu, ContextMenuTrigger } from '@/components/ui/context-menu'
import { cn } from '@/lib/utils'

function formatDay(iso: string): string {
  // UTC noon so a date-only string cannot slip a day in a negative timezone.
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  })
}

interface RowProps {
  issue: IssueRecord
  today: string
  selected: boolean
  focused: boolean
  dragging: boolean
  canEdit: boolean
  onToggleSelect: (id: string, shiftKey: boolean) => void
  onOpen: (issue: IssueRecord) => void
  onPointAt: (id: string) => void
  wasJustDragged: () => boolean
  renderMenu: (issue: IssueRecord) => ReactNode
}

function IssueRow(props: RowProps) {
  const {
    issue,
    today,
    selected,
    focused,
    dragging,
    canEdit,
    onToggleSelect,
    onOpen,
    onPointAt,
    wasJustDragged,
    renderMenu,
  } = props
  const { attributes, listeners, setNodeRef } = useDraggable({
    id: issue.id,
    disabled: !canEdit,
  })
  const overdue = isOverdue(issue, today)
  const dateIso = issue.dueDate ?? issue.createdAt.toISOString().slice(0, 10)

  return (
    <li ref={setNodeRef} data-issue-row={issue.id} data-testid="issue-row">
      <ContextMenu
        onOpenChange={(open) => {
          // Right-clicking is also pointing: the cursor follows the menu.
          if (open) onPointAt(issue.id)
        }}
      >
        <ContextMenuTrigger asChild>
          <div
            className={cn(
              'flex items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-accent/50',
              selected && 'bg-accent',
              focused && 'ring-2 ring-ring ring-inset',
              dragging && 'opacity-40',
            )}
          >
            <Checkbox
              checked={selected}
              onClick={(e) => {
                e.stopPropagation()
                onToggleSelect(issue.id, e.shiftKey)
              }}
              aria-label={`Select ${issue.title}`}
            />
            {/* The row body doubles as the drag grip; the checkbox sits outside it. */}
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none"
              {...attributes}
              {...listeners}
              onClick={() => {
                if (wasJustDragged()) return
                onOpen(issue)
              }}
              aria-label={`Open #${issue.number} ${issue.title}`}
            >
              <PriorityIcon priority={issue.priority} />
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                #{issue.number}
              </span>
              <StateDot state={issue.state} />
              {issue.parentTitle !== null && (
                <span
                  className="max-w-40 shrink-0 truncate text-xs text-muted-foreground"
                  title={`Sub-issue of ${issue.parentTitle}`}
                >
                  {issue.parentTitle} &rsaquo;
                </span>
              )}
              <span
                className={cn(
                  'min-w-0 truncate',
                  issue.state.isCompleted &&
                    'text-muted-foreground line-through',
                )}
              >
                {issue.title}
              </span>
              {issue.childCount > 0 && (
                <span
                  className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
                  title={`${issue.completedChildCount} of ${issue.childCount} sub-issue${issue.childCount === 1 ? '' : 's'} done`}
                >
                  <SubProgressRing
                    done={issue.completedChildCount}
                    total={issue.childCount}
                  />
                  {issue.completedChildCount}/{issue.childCount}
                </span>
              )}
              {issue.milestone && (
                <span className="shrink-0 text-xs text-muted-foreground">
                  &rsaquo; {issue.milestone}
                </span>
              )}
              <span className="flex-1" />
              {issue.labels.map((label) => (
                <LabelChip key={label.id} label={label} />
              ))}
              <CreatorAvatar name={issue.createdByName} />
              <SourceIcon
                source={issue.source}
                sourceLabel={issue.sourceLabel}
                createdByName={issue.createdByName}
              />
              <span
                className={cn(
                  'w-14 shrink-0 text-right text-xs tabular-nums',
                  overdue
                    ? 'font-medium text-destructive'
                    : 'text-muted-foreground',
                )}
                data-overdue={overdue}
              >
                {formatDay(dateIso)}
              </span>
            </button>
          </div>
        </ContextMenuTrigger>
        {canEdit && renderMenu(issue)}
      </ContextMenu>
    </li>
  )
}

interface GroupProps {
  group: IssueGroup
  today: string
  collapsed: boolean
  dragActive: boolean
  draggingIds: ReadonlySet<string>
  selected: ReadonlySet<string>
  focusedId: string | null
  canEdit: boolean
  onToggleCollapsed: (stateId: string) => void
  onAdd: (stateId: string) => void
  onToggleSelect: (id: string, shiftKey: boolean) => void
  onOpen: (issue: IssueRecord) => void
  onPointAt: (id: string) => void
  wasJustDragged: () => boolean
  renderMenu: (issue: IssueRecord) => ReactNode
}

function StateGroup(props: GroupProps) {
  const { group, collapsed, dragActive, draggingIds, selected, focusedId } =
    props
  const { state, items } = group
  // The whole section is the drop target, so a collapsed one still takes a drop.
  const { setNodeRef, isOver } = useDroppable({ id: stateDropId(state.id) })

  return (
    <section
      ref={setNodeRef}
      data-testid="issue-state-section"
      data-state-id={state.id}
      className={cn(
        'rounded-lg border bg-card',
        dragActive && isOver && 'border-primary bg-accent/40',
      )}
    >
      <div className="flex items-center gap-2 px-2 py-1.5">
        <button
          type="button"
          className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-accent"
          onClick={() => props.onToggleCollapsed(state.id)}
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${state.label}`}
        >
          <ChevronRight
            className={cn(
              'h-4 w-4 transition-transform',
              !collapsed && 'rotate-90',
            )}
          />
        </button>
        <StateDot state={state} />
        <span className="text-sm font-medium">{state.label}</span>
        <span
          className="text-xs tabular-nums text-muted-foreground"
          data-testid="issue-state-count"
        >
          {items.length}
        </span>
        <span className="flex-1" />
        {props.canEdit && (
          <button
            type="button"
            className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:bg-accent"
            onClick={() => props.onAdd(state.id)}
            aria-label={`Add issue to ${state.label}`}
          >
            <Plus className="h-4 w-4" />
          </button>
        )}
      </div>

      {!collapsed && items.length > 0 && (
        <ul className="px-1 pb-1">
          {items.map((issue) => (
            <IssueRow
              key={issue.id}
              issue={issue}
              today={props.today}
              selected={selected.has(issue.id)}
              focused={focusedId === issue.id}
              dragging={draggingIds.has(issue.id)}
              canEdit={props.canEdit}
              onToggleSelect={props.onToggleSelect}
              onOpen={props.onOpen}
              onPointAt={props.onPointAt}
              wasJustDragged={props.wasJustDragged}
              renderMenu={props.renderMenu}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

export interface IssueListProps {
  groups: Array<IssueGroup>
  issues: Array<IssueRecord>
  collapsed: ReadonlySet<string>
  selected: ReadonlySet<string>
  focusedId: string | null
  canEdit: boolean
  onToggleCollapsed: (stateId: string) => void
  /** Called while dragging over a collapsed section so it opens. */
  onExpand: (stateId: string) => void
  onAdd: (stateId: string) => void
  onToggleSelect: (id: string, shiftKey: boolean) => void
  onOpen: (issue: IssueRecord) => void
  onPointAt: (id: string) => void
  onMove: (issueIds: Array<string>, stateId: string) => void
  renderMenu: (issue: IssueRecord) => ReactNode
}

export function IssueList(props: IssueListProps) {
  const { groups, issues, collapsed, selected, canEdit } = props
  const [dragging, setDragging] = useState<{
    issue: IssueRecord
    ids: Array<string>
  } | null>(null)
  const dragEndedAt = useRef(0)
  const today = useToday()

  // 5px of travel before a drag starts, so a plain click still opens the issue.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
  )

  // A browser fires `click` on the element a drag began from; ignore that one.
  const wasJustDragged = useCallback(
    () => performance.now() - dragEndedAt.current < 250,
    [],
  )

  const draggingIds = useMemo(() => new Set(dragging?.ids ?? []), [dragging])

  const handleDragStart = (event: DragStartEvent) => {
    const id = String(event.active.id)
    const issue = issues.find((i) => i.id === id)
    if (!issue) return
    // Dragging a selected row moves the whole selection, like the bulk bar.
    setDragging({ issue, ids: selected.has(id) ? [...selected] : [id] })
  }

  const handleDragOver = (event: DragOverEvent) => {
    const stateId = droppedStateId(event.over)
    if (stateId !== null && collapsed.has(stateId)) props.onExpand(stateId)
  }

  const handleDragEnd = (event: DragEndEvent) => {
    dragEndedAt.current = performance.now()
    const inFlight = dragging
    setDragging(null)
    const stateId = droppedStateId(event.over)
    if (stateId === null || inFlight === null) return
    const moving = issuesToMove(inFlight.ids, issues, stateId)
    if (moving.length > 0) props.onMove(moving, stateId)
  }

  const handleDragCancel = () => {
    dragEndedAt.current = performance.now()
    setDragging(null)
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={pointerWithin}
      // A hovered section can expand mid-drag, so re-read every rect as it moves.
      measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
    >
      <div className="space-y-2">
        {groups.map((group) => (
          <StateGroup
            key={group.state.id}
            group={group}
            today={today}
            collapsed={collapsed.has(group.state.id)}
            dragActive={dragging !== null}
            draggingIds={draggingIds}
            selected={selected}
            focusedId={props.focusedId}
            canEdit={canEdit}
            onToggleCollapsed={props.onToggleCollapsed}
            onAdd={props.onAdd}
            onToggleSelect={props.onToggleSelect}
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
