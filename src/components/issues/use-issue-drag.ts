// src/components/issues/use-issue-drag.ts
// The drag-to-change-state behaviour shared by the list and the kanban board:
// 5px of travel before a drag starts, dragging a selected issue moves the whole
// selection, a drop on a state moves only the issues not already there, and the
// click a browser fires after a drag is ignored. The write itself is the
// caller's `onMove` (the board's one move mutation).

import { useCallback, useMemo, useRef, useState } from 'react'
import { PointerSensor, useSensor, useSensors } from '@dnd-kit/core'
import type { DragEndEvent, DragOverEvent, DragStartEvent } from '@dnd-kit/core'
import type { IssueRecord } from '@/data/models'
import { droppedStateId, issuesToMove } from '@/lib/issue-board/list-model'

export interface IssueDragOptions {
  issues: ReadonlyArray<IssueRecord>
  selected: ReadonlySet<string>
  onMove: (issueIds: Array<string>, stateId: string) => void
  /** Called while dragging over a state, so a collapsed list section can open. */
  onHoverState?: (stateId: string) => void
}

export function useIssueDrag(options: IssueDragOptions) {
  const { issues, selected, onMove, onHoverState } = options
  const [dragging, setDragging] = useState<{
    issue: IssueRecord
    ids: Array<string>
  } | null>(null)
  // No drag has ended yet: a click in the first 250 ms after page load is a click.
  const dragEndedAt = useRef(Number.NEGATIVE_INFINITY)

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
  )

  // A browser fires `click` on the element a drag began from; ignore that one.
  const wasJustDragged = useCallback(
    () => performance.now() - dragEndedAt.current < 250,
    [],
  )

  const draggingIds = useMemo(() => new Set(dragging?.ids ?? []), [dragging])

  const onDragStart = (event: DragStartEvent) => {
    const id = String(event.active.id)
    const issue = issues.find((i) => i.id === id)
    if (!issue) return
    // Dragging a selected row moves the whole selection, like the bulk bar.
    setDragging({ issue, ids: selected.has(id) ? [...selected] : [id] })
  }

  const onDragOver = (event: DragOverEvent) => {
    const stateId = droppedStateId(event.over)
    if (stateId !== null) onHoverState?.(stateId)
  }

  const onDragEnd = (event: DragEndEvent) => {
    dragEndedAt.current = performance.now()
    const inFlight = dragging
    setDragging(null)
    const stateId = droppedStateId(event.over)
    if (stateId === null || inFlight === null) return
    const moving = issuesToMove(inFlight.ids, issues, stateId)
    if (moving.length > 0) onMove(moving, stateId)
  }

  const onDragCancel = () => {
    dragEndedAt.current = performance.now()
    setDragging(null)
  }

  return {
    sensors,
    dragging,
    draggingIds,
    wasJustDragged,
    handlers: { onDragStart, onDragOver, onDragEnd, onDragCancel },
  }
}
