/**
 * TableNode — interactive React Flow node for ER diagram tables
 * Supports inline column editing, creation, deletion, notes, and real-time sync
 * column-reorder: raw pointer-event drag (document-level listeners, rAF throttled)
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from '@xyflow/react'
import { Link2, MessageCircle } from 'lucide-react'
import { toast } from 'sonner'
import { ColumnRow } from './column/ColumnRow'
import { ColumnHandles } from './column/ColumnHandles'
import { ColumnNotePopover } from './column/ColumnNotePopover'
import { AddColumnRow } from './column/AddColumnRow'
import { DeleteColumnDialog } from './column/DeleteColumnDialog'
import { InlineNameEditor } from './column/InlineNameEditor'
import { InsertionLine } from './column/InsertionLine'
import { TableNodeContextMenu } from './TableNodeContextMenu'
import { TableRelationsPanel } from './TableRelationsPanel'
import { CommentThreadPopover } from './CommentThreadPopover'
import { TableNotePopover } from './TableNotePopover'
import { TableDisplayNamePopover } from './TableDisplayNamePopover'
import { useWhiteboardPermissions } from './whiteboard-permissions-context'
import type { ColumnDetailsPatch } from './column/ColumnDetailsPopover'
import type { Column } from '@/data/models'
import type {
  RelationshipEdgeType,
  TableNodeData,
} from '@/lib/react-flow/types'
import type { ColumnRelationship, EditingField } from './column/types'
import type { DataType } from '@/data/schema'
import type { Dialect } from '@/lib/ddl-generator'
import { getDirectlyRelatedTableIds } from '@/lib/react-flow/highlighting'
import { usePrefersReducedMotion } from '@/hooks/use-prefers-reduced-motion'
import {
  LOD_ZOOM_THRESHOLD,
  useForceFullDetail,
} from '@/lib/react-flow/level-of-detail'
import { useCanvasEdit, useCanvasMode } from '@/lib/react-flow/canvas-mode'
import {
  HEADER_H,
  ROW_H,
  computeTableHeight,
  getEffectiveShowMode,
  getVisibleColumnsForShowMode,
} from '@/lib/react-flow/canvas-node-geometry'
import { getCachedTableWidth } from '@/lib/react-flow/canvas-node-metrics'
import { useT } from '@/lib/i18n/use-t'

// Row height constant for InsertionLine positioning (matches minHeight in
// ColumnRow) — sourced from canvas-node-geometry.ts's ROW_H so the DOM path
// and the canvas draw (CanvasNodeLayer.tsx) can never drift apart.
const COLUMN_ROW_HEIGHT = ROW_H

interface TableNodeProps {
  id: string
  data: TableNodeData
  selected?: boolean
}

/**
 * Minimal column row rendered when LOD-collapsed (GH #121 perf, opt #3) or
 * under canvas mode's chrome-light strip (tactical plan Phase 1) — keeps
 * ONLY the 4 column-level handles, at the same row height as the full
 * ColumnRow, so edge routing/drag-to-connect never lose their anchor point
 * while zoomed out (column-level handles are fragile and required — see
 * ColumnRow.tsx / project conventions). Skips every other bit of per-column
 * DOM: drag handle, constraint badges, name/type text, tooltips, note/
 * duplicate/delete buttons — the actual DOM-weight win.
 *
 * Carries the same `column-row` class ColumnRow.tsx's full row uses —
 * required so the theme's `.column-row:hover > .react-flow__handle.source`
 * hover-reveal rule (react-flow-theme.css) still fires here; source handles
 * are `pointer-events: none` by default (project override of RF's
 * `connectionindicator`) and only become interactive on `.column-row`
 * hover, so without this class a source handle in this row could never
 * start a drag-to-connect.
 */
function LodColumnRow({
  column,
  tableId,
  isLast,
  onDoubleClick,
  onMouseDown,
}: {
  column: Column
  tableId: string
  isLast: boolean
  /**
   * Canvas mode's chrome-light double-click-to-edit entry (tactical plan
   * Phase 3) — only wired at the canvas-mode call site (and only when
   * `canEdit`); the plain LOD-zoom-collapse call site below leaves this
   * unset, so zoomed-out full-DOM boards gain no new double-click
   * behavior. Stops propagation so the column double-click doesn't also
   * fire the table wrapper's own header double-click handler.
   */
  onDoubleClick?: () => void
  /**
   * LizMeter #53 fix — sibling of `onDoubleClick` above, feeding
   * `registerEditPress` (see CanvasEditContextValue's doc comment). Wired
   * the same way and at the same call site as `onDoubleClick`: only under
   * canvas mode, only when `canEdit`.
   */
  onMouseDown?: () => void
}) {
  return (
    <div
      className="column-row"
      style={{
        position: 'relative',
        minHeight: `${COLUMN_ROW_HEIGHT}px`,
        borderBottom: isLast ? 'none' : '1px solid var(--rf-table-border)',
      }}
      onDoubleClick={
        onDoubleClick
          ? (e) => {
              e.stopPropagation()
              onDoubleClick()
            }
          : undefined
      }
      onMouseDown={
        onMouseDown
          ? (e) => {
              e.stopPropagation()
              onMouseDown()
            }
          : undefined
      }
    >
      <ColumnHandles tableId={tableId} columnId={column.id} />
    </div>
  )
}

/**
 * Whether a pointer event on the chrome-light wrapper landed in the header
 * band. The wrapper is scaled by the React Flow zoom, so the offset is
 * normalised against the wrapper's own rendered height.
 */
function isHeaderPress(
  e: { clientY: number; currentTarget: HTMLElement },
  unscaledHeight: number,
): boolean {
  const rect = e.currentTarget.getBoundingClientRect()
  if (rect.height <= 0) return false
  return ((e.clientY - rect.top) / rect.height) * unscaledHeight < HEADER_H
}

export const TableNode = memo(
  ({ data, selected }: TableNodeProps) => {
    const t = useT()
    const { canEdit } = useWhiteboardPermissions()
    const {
      table,
      showMode,
      isActiveHighlighted,
      isHighlighted,
      isRelationsPreviewOpen,
      onColumnCreate,
      onColumnUpdate,
      onColumnDelete,
      onColumnDuplicate,
      onRequestTableDelete,
      onFocusTable,
      onJumpToTable,
      onExportDdl,
      onPreviewRelations,
      areas,
      onAddToArea,
      onRemoveFromArea,
      edges = [],
      relationsEdges = [],
      tableNameById = new Map(),
      onColumnReorder,
      emitColumnReorder,
      isQueueFullForTable,
      setLocalDragging,
      bumpReorderTick,
      commentThreads = [],
      canComment = false,
      currentUserId = '',
      canModerateComments = false,
      onCreateTableComment,
      onReplyComment,
      onEditComment,
      onDeleteComment,
      onResolveComment,
      onTableNoteSave,
      onTableRename,
      onTableDisplayNameSave,
    } = data

    const columns = table.columns

    // --- Local editing state ---
    const [editingField, setEditingField] = useState<EditingField | null>(null)

    // Table header name is being renamed inline (InlineNameEditor, same
    // pattern as a column name). Local to this node: only one user edits it.
    const [isRenamingName, setIsRenamingName] = useState(false)
    const headerRef = useRef<HTMLDivElement>(null)

    // Which column has a pending delete confirmation dialog
    const [deletingColumn, setDeletingColumn] = useState<Column | null>(null)

    // Header hover state — controls X delete button visibility
    const [isHeaderHovered, setIsHeaderHovered] = useState(false)

    // Which popover (if any) the chrome-light branch's right-click context
    // menu opened (tactical plan: canvas-table-affordances) — Note/Comment
    // opened this way NEVER call requestEdit; the table stays canvas-drawn
    // while the popover floats above it (portaled to body by Radix). Declared
    // unconditionally here (not inside the `isChromeLightTarget` branch
    // below) since hooks must run every render regardless of which branch
    // this component takes.
    const [chromeLightPopover, setChromeLightPopover] = useState<
      'note' | 'comment' | null
    >(null)

    // Which column's field-note popover (if any) the canvas-native
    // `fieldnote` affordance opened (tactical plan:
    // canvas-field-note-popover) — holds the columnId, not a boolean, since
    // the popover must anchor at that specific column's row. Declared
    // unconditionally alongside `chromeLightPopover` for the same
    // hooks-must-run-every-render reason.
    const [chromeLightFieldNote, setChromeLightFieldNote] = useState<
      string | null
    >(null)

    // --- Drag-and-drop reorder state (raw pointer events) ---
    const [activeId, setActiveId] = useState<string | null>(null)
    const [overIndex, setOverIndex] = useState<number | null>(null)
    const preDragOrderRef = useRef<Array<string>>([])
    const preDragColumnsRef = useRef<Array<Column>>([])
    const prefersReducedMotion = usePrefersReducedMotion()
    // Snapshot of column row rects captured at drag start (viewport coords)
    const columnRectsRef = useRef<
      Array<{ id: string; top: number; bottom: number; mid: number }>
    >([])
    const columnRowsRef = useRef<HTMLDivElement | null>(null)

    // The document-level drag effect below (`[activeId]`) reads these
    // callback props only from inside pointer-event handlers fired while a
    // drag is in progress. Its cleanup unconditionally calls
    // `setLocalDragging(table.id, false)` when `activeId` is still truthy
    // (treating that case as "unmounted mid-drag, restore state") — so if
    // any of these callback identities changed and the effect were re-keyed
    // on them, a re-render mid-drag would refire the cleanup and falsely
    // signal "drag ended" to the parent/siblings. Route them through refs,
    // kept current every render, so the effect keeps depending only on
    // `activeId` while every handler still calls the latest callback.
    const onColumnReorderRef = useRef(onColumnReorder)
    onColumnReorderRef.current = onColumnReorder
    const emitColumnReorderRef = useRef(emitColumnReorder)
    emitColumnReorderRef.current = emitColumnReorder
    const bumpReorderTickRef = useRef(bumpReorderTick)
    bumpReorderTickRef.current = bumpReorderTick
    const setLocalDraggingRef = useRef(setLocalDragging)
    setLocalDraggingRef.current = setLocalDragging

    // Determine visual state classes. Hover highlight is driven imperatively
    // by ReactFlowCanvas.tsx's DOM-class effect (`.rf-hover-highlighted` in
    // react-flow-theme.css) instead of a setNodes-driven prop, so a hover no
    // longer rebuilds/re-renders the full node array.
    const highlightClass = isActiveHighlighted
      ? 'active-highlighted'
      : isHighlighted
        ? 'highlighted'
        : ''

    // Canvas mode (tactical plan Phase 1, "DOM strip to handles-only
    // anchors"): CanvasNodeLayer paints this table's visuals on <canvas>,
    // so TableNode renders only a sized wrapper + per-column handles (no
    // header text/buttons/badges, no ColumnRow bodies, no AddColumnRow) —
    // UNLESS this table is the active edit overlay (tactical plan Phase 3,
    // "In-place DOM edit overlay"), in which case it falls through to the
    // full-DOM render below instead. See `isChromeLightTarget` and the
    // early `if` return further down.
    const canvasMode = useCanvasMode()
    const {
      editingTableId,
      initialEditingField,
      affordanceRequest,
      consumeAffordance,
      requestEdit,
      registerEditPress,
      cancelEditPress,
    } = useCanvasEdit()

    // Level-of-detail (GH #121 perf, opt #3): below LOD_ZOOM_THRESHOLD,
    // render each column as a minimal handles-only LodColumnRow instead of
    // the full interactive ColumnRow (columns are still mapped — see the
    // .map call below — so edge anchors survive) — cuts DOM weight
    // dramatically on a dense, zoomed-out board. `useStore` selects a
    // derived boolean (not the raw zoom number) so this only re-renders when
    // the board crosses the threshold, not on every pan/zoom tick.
    // forceFullDetail (from ForceFullDetailContext) overrides this during
    // image export, which rasterizes the live DOM and must always capture
    // full detail regardless of the current on-screen zoom. Bug fix
    // (dogfooding, tactical plan Phase 3): a dense canvas-mode board's
    // working zoom is typically BELOW LOD_ZOOM_THRESHOLD — exactly where
    // canvas mode gets used — so without the `editingTableId !== table.id`
    // carve-out, the edit overlay's own full-DOM render would still collapse
    // every column to handles-only LodColumnRow, leaving nothing to edit
    // (0 inputs, empty column text) and silently swallowing the seeded
    // editingField above. The overlay table is therefore ALWAYS exempt from
    // LOD collapse — it renders full ColumnRows regardless of zoom, the same
    // way `forceFullDetail` exempts image export.
    const forceFullDetail = useForceFullDetail()
    const isZoomedBelowLodThreshold = useStore(
      (s) => s.transform[2] < LOD_ZOOM_THRESHOLD,
    )
    const isLodCollapsed =
      isZoomedBelowLodThreshold &&
      !forceFullDetail &&
      editingTableId !== table.id

    // Seed editingField from initialEditingField the first render this
    // table becomes the active overlay, so a double-clicked column's editor
    // opens immediately (tactical plan Phase 3, step 3). Guarded by a
    // per-instance ref comparing object identity (not by clearing the
    // shared context value) — fires exactly once per requestEdit() call
    // even though this effect's other deps (canvasMode) can change
    // independently, and keeps CanvasEditContext's value free of a
    // TableNode-owned "consumed" flag.
    const consumedInitialEditRef = useRef<typeof initialEditingField>(null)
    useEffect(() => {
      if (!canvasMode || editingTableId !== table.id) return
      if (!initialEditingField || initialEditingField.tableId !== table.id)
        return
      if (consumedInitialEditRef.current === initialEditingField) return
      consumedInitialEditRef.current = initialEditingField
      if (initialEditingField.field === 'tableName') {
        if (canEdit) setIsRenamingName(true)
      } else if (initialEditingField.columnId && initialEditingField.field) {
        setEditingField({
          columnId: initialEditingField.columnId,
          field: initialEditingField.field,
        })
      }
    }, [canvasMode, editingTableId, table.id, initialEditingField, canEdit])

    // Consume a header-icon affordance click (note / comment / relations) for
    // THIS table — clicking a canvas-drawn header icon opens the matching
    // in-place popover (note/comment) or the relations panel, WITHOUT entering
    // the edit overlay. The request is cleared on the canvas once handled, so
    // it fires exactly once per click even if this node later remounts.
    useEffect(() => {
      if (!canvasMode || !affordanceRequest) return
      if (affordanceRequest.tableId !== table.id) return
      consumeAffordance(affordanceRequest)
      // Mutually exclusive open state (tactical plan:
      // canvas-field-note-popover) — opening one popover/panel always
      // closes any other so two note popovers can never both be open.
      if (affordanceRequest.kind === 'relations') {
        setChromeLightFieldNote(null)
        onPreviewRelations?.(table.id)
      } else if (affordanceRequest.kind === 'fieldnote') {
        setChromeLightPopover(null)
        setChromeLightFieldNote(affordanceRequest.columnId ?? null)
      } else {
        setChromeLightFieldNote(null)
        setChromeLightPopover(affordanceRequest.kind)
      }
    }, [
      canvasMode,
      affordanceRequest,
      consumeAffordance,
      table.id,
      onPreviewRelations,
    ])

    // LOD parity (tactical plan Phase 4, item 4): below LOD_ZOOM_THRESHOLD,
    // the chrome-light DOM must collapse to header-only the SAME way
    // CanvasNodeLayer's draw loop does — getEffectiveShowMode is the single
    // source of truth both paths consult so canvas rows and DOM handle rows
    // can never disagree (edge anchors depend on handle y === canvas row
    // y). `isZoomedBelowLodThreshold` is already selected as a derived
    // boolean (not the raw zoom number) to avoid re-rendering on every
    // pan/zoom tick — passed straight through (getEffectiveShowMode takes
    // the boolean directly, not a zoom number, so both call sites share one
    // typed contract instead of TableNode reverse-engineering a synthetic
    // zoom sentinel — Hermes review WARNING 1). `forceFullDetail` keeps the
    // same export exemption LOD collapse already has elsewhere in this
    // component.
    const effectiveShowMode = getEffectiveShowMode(
      showMode,
      isZoomedBelowLodThreshold,
      forceFullDetail,
    )
    const chromeLightRowColumns = useMemo(
      () => getVisibleColumnsForShowMode(columns, effectiveShowMode),
      [columns, effectiveShowMode],
    )

    // Row index of the open field note within the currently visible
    // (chrome-light) column set — used to anchor ColumnNotePopover beside
    // the exact row the canvas glyph was drawn over (tactical plan:
    // canvas-field-note-popover, locked decision #2). `chromeLightRowColumns`
    // above is the same visible/effective-show-mode set the canvas draw
    // loop iterates, so this index can never disagree with the painted row.
    const fieldNoteIndex = useMemo(
      () =>
        chromeLightFieldNote
          ? chromeLightRowColumns.findIndex(
              (c) => c.id === chromeLightFieldNote,
            )
          : -1,
      [chromeLightFieldNote, chromeLightRowColumns],
    )
    const chromeLightWidth = useMemo(
      () => getCachedTableWidth(table.id, table.name, columns, table.width),
      [table.id, table.name, columns, table.width],
    )
    const chromeLightHeight = computeTableHeight(chromeLightRowColumns.length)

    // Pre-compute a map from columnId to affected edges for fast delete checks
    const columnEdgeMap = useMemo(() => {
      const map = new Map<string, Array<RelationshipEdgeType>>()
      edges.forEach((edge: RelationshipEdgeType) => {
        const srcId = edge.data?.relationship.sourceColumnId
        const tgtId = edge.data?.relationship.targetColumnId
        if (srcId) {
          if (!map.has(srcId)) map.set(srcId, [])
          map.get(srcId)!.push(edge)
        }
        if (tgtId && tgtId !== srcId) {
          if (!map.has(tgtId)) map.set(tgtId, [])
          map.get(tgtId)!.push(edge)
        }
      })
      return map
    }, [edges])

    // Related edges for the attached relations panel (1-hop neighbors).
    // Sourced from relationsEdges (pre-filtered via filterValidEdges), NOT
    // the raw `edges` above — a relationship whose sourceColumn/targetColumn
    // snapshot references a column deleted elsewhere must never reach the
    // panel, or it would render a connection line naming a column that no
    // longer exists.
    const relatedEdges = useMemo(
      () => getDirectlyRelatedTableIds(table.id, relationsEdges).relatedEdges,
      [table.id, relationsEdges],
    )

    // Comment badge (GH #110) — count of UNRESOLVED threads anchored to this
    // table, shown on the header comment button.
    const unresolvedCommentCount = useMemo(
      () => commentThreads.filter((t) => !t.root.resolved).length,
      [commentThreads],
    )

    // --- Edit handlers ---
    const handleStartEdit = useCallback(
      (columnId: string, field: 'name' | 'dataType') => {
        setEditingField({ columnId, field })
      },
      [],
    )

    const handleCommitEdit = useCallback(
      (columnId: string, field: 'name' | 'dataType', value: string) => {
        setEditingField(null)
        if (!onColumnUpdate) return
        // LizMeter #53 no-op-write fix: this is the single funnel both the
        // 'name' (InlineNameEditor) and 'dataType' (DataTypeSelector)
        // commits pass through, including the forced .blur() the commit-
        // on-exit effect above fires when a table loses the overlay
        // mid-edit with no typing. Without this dirty check, closing an
        // editor with an unchanged value still writes to the DB and
        // broadcasts to every collaborator over Socket.IO.
        const current = columns.find((c) => c.id === columnId)
        if (current && String(current[field]) === value) return
        onColumnUpdate(columnId, table.id, {
          [field]: value as unknown as Partial<DataType>,
        })
      },
      [table.id, onColumnUpdate, columns],
    )

    const handleCancelEdit = useCallback(() => {
      setEditingField(null)
    }, [])

    // GH #121 data-loss fix: LOD-collapsing the row a user is mid-edit on
    // would unmount ColumnRow (and its InlineNameEditor/DataTypeSelector)
    // without ever firing blur/focusout (WHATWG ancestor-unmount quirk),
    // silently dropping typed-but-uncommitted text and leaving `editingField`
    // dangling (so zooming back in re-opens an editor the user never closed).
    // A plain `useEffect` keyed on `isLodCollapsed` can't fix this on its own
    // — the render that flips `isLodCollapsed` true is the SAME commit that
    // unmounts the row, so by the time any effect runs the live input is
    // already gone. The per-column carve-out below (see the columns .map)
    // keeps the row currently being edited mounted as a full ColumnRow
    // through the collapse; this effect then forces that still-live row to
    // resolve through its OWN existing, already-correct handlers — a real
    // `.blur()` call for a name edit (InlineNameEditor's blur commits, and
    // already guards empty input by canceling instead — see
    // InlineNameEditor.tsx), or a direct cancel for a dataType edit
    // (DataTypeSelector's own close-without-selection path also cancels —
    // see DataTypeSelector.tsx — and there's no persisted value to lose for
    // an unmade combobox selection). Only after this resolves (editingField
    // clears) is the row free to actually collapse to LodColumnRow.
    //
    // Tactical plan Phase 3 ("In-place DOM edit overlay") reuses this EXACT
    // effect for its own commit-on-exit requirement rather than inventing a
    // new one. `isNotOverlayTarget` is true whenever, under canvas mode,
    // this table is NOT the active edit overlay — true for the other ~38
    // tables that were never being edited (a no-op below, since editingField
    // is null for them), AND true the render the overlay moves OFF this
    // table (pane click / Escape / double-click-another) while it still had
    // an open edit — same one-commit-same-unmount race as the LOD case
    // above, same fix (the `isChromeLightTarget` carve-out further down
    // keeps this table on the full-DOM path while editingField is still
    // open, mirroring the LOD per-column carve-out), same resolution path
    // (blur / cancel).
    //
    // NOTE: relations preview does NOT force full-DOM under canvas anymore —
    // the relations list is drawn on the canvas itself (CanvasNodeLayer) and
    // the related tables highlight in place, so a relations-open table stays
    // chrome-light (no DOM swap). The DOM `TableRelationsPanel` below only
    // renders in true DOM mode (canvasMode false — e.g. the focus overlay).
    const isNotOverlayTarget = canvasMode && editingTableId !== table.id
    useEffect(() => {
      if (!(isLodCollapsed || isNotOverlayTarget) || !editingField) return
      if (editingField.field === 'name') {
        columnRowsRef.current
          ?.querySelector<HTMLInputElement>('input[type="text"]')
          ?.blur()
      } else {
        handleCancelEdit()
      }
    }, [isLodCollapsed, isNotOverlayTarget, editingField, handleCancelEdit])

    // Same commit-on-exit as the column editors above: when the overlay
    // moves off this table mid-rename, blur the header input so its own
    // blur handler commits (or reverts an empty name) before the table
    // collapses back to chrome-light.
    useEffect(() => {
      if (!(isLodCollapsed || isNotOverlayTarget) || !isRenamingName) return
      const input =
        headerRef.current?.querySelector<HTMLInputElement>('input[type="text"]')
      if (input) input.blur()
      else setIsRenamingName(false)
    }, [isLodCollapsed, isNotOverlayTarget, isRenamingName])

    const handleCommitRename = useCallback(
      (value: string) => {
        setIsRenamingName(false)
        // Unchanged name sends nothing (the editor already trims).
        if (value === table.name) return
        onTableRename?.(table.id, value)
      },
      [table.id, table.name, onTableRename],
    )

    const handleCancelRename = useCallback(() => {
      setIsRenamingName(false)
    }, [])

    const handleToggleConstraint = useCallback(
      (
        columnId: string,
        constraint: 'isPrimaryKey' | 'isNullable' | 'isUnique',
        value: boolean,
      ) => {
        if (!onColumnUpdate) return
        // PK ON: auto-set isNullable=false + isUnique=true
        if (constraint === 'isPrimaryKey' && value === true) {
          onColumnUpdate(columnId, table.id, {
            isPrimaryKey: true,
            isNullable: false,
            isUnique: true,
          })
        } else {
          onColumnUpdate(columnId, table.id, { [constraint]: value })
        }
      },
      [table.id, onColumnUpdate],
    )

    // --- Delete handlers ---
    const handleDeleteColumn = useCallback(
      (column: Column) => {
        const affectedEdges = columnEdgeMap.get(column.id) ?? []
        if (affectedEdges.length > 0) {
          // Show confirmation dialog
          setDeletingColumn(column)
        } else {
          // Immediate optimistic delete — no dialog
          if (editingField?.columnId === column.id) {
            setEditingField(null)
          }
          if (onColumnDelete) {
            onColumnDelete(column.id, table.id)
          }
        }
      },
      [columnEdgeMap, editingField, table.id, onColumnDelete],
    )

    const handleConfirmDelete = useCallback(() => {
      if (!deletingColumn) return
      // FM-06: exit edit mode if deleting the column being edited
      if (editingField?.columnId === deletingColumn.id) {
        setEditingField(null)
      }
      if (onColumnDelete) {
        onColumnDelete(deletingColumn.id, table.id)
      }
      setDeletingColumn(null)
    }, [deletingColumn, editingField, table.id, onColumnDelete])

    const handleCancelDelete = useCallback(() => {
      setDeletingColumn(null)
    }, [])

    // Build relationship data for the delete dialog
    const affectedRelationships = useMemo((): Array<ColumnRelationship> => {
      if (!deletingColumn) return []
      const affectedEdges = columnEdgeMap.get(deletingColumn.id) ?? []
      return affectedEdges.map((edge) => {
        const rel = edge.data!.relationship
        return {
          id: edge.id,
          sourceTableName:
            tableNameById.get(rel.sourceTableId) ?? rel.sourceTableId,
          sourceColumnName: rel.sourceColumn.name,
          targetTableName:
            tableNameById.get(rel.targetTableId) ?? rel.targetTableId,
          targetColumnName: rel.targetColumn.name,
          cardinality: edge.data!.cardinality,
        }
      })
    }, [deletingColumn, columnEdgeMap, tableNameById])

    // --- Table delete handler ---
    const handleRequestTableDelete = useCallback(() => {
      onRequestTableDelete?.(table.id)
    }, [onRequestTableDelete, table.id])

    // --- Table note handler (table-level twin of column notes) ---
    const handleTableNoteSave = useCallback(
      (description: string) => onTableNoteSave?.(table.id, description),
      [table.id, onTableNoteSave],
    )

    // --- Table 中文名稱 handler ---
    const handleTableDisplayNameSave = useCallback(
      (displayName: string) => onTableDisplayNameSave?.(table.id, displayName),
      [table.id, onTableDisplayNameSave],
    )

    // --- Column definition fields handler (中文名稱 / 長度 / 初始值 / 代碼檔) ---
    const handleDetailsUpdate = useCallback(
      (columnId: string, patch: ColumnDetailsPatch) => {
        if (!onColumnUpdate) return
        onColumnUpdate(columnId, table.id, patch)
      },
      [table.id, onColumnUpdate],
    )

    // --- Export DDL handler ---
    const handleExportDdl = useCallback(
      (dialect: Dialect) => {
        onExportDdl?.(table.id, dialect)
      },
      [onExportDdl, table.id],
    )

    // --- Duplicate handler ---
    const handleDuplicateColumn = useCallback(
      (column: Column) => {
        if (onColumnDuplicate) {
          onColumnDuplicate(column)
        }
      },
      [onColumnDuplicate],
    )

    // --- Create handler ---
    const handleCreate = useCallback(
      async (data: { name: string; dataType: DataType; order: number }) => {
        if (onColumnCreate) {
          try {
            await onColumnCreate(table.id, data)
          } catch (error) {
            console.error('Failed to create column:', error)
            throw error
          }
        }
      },
      [table.id, onColumnCreate],
    )

    // --- Column description (note) handler ---
    const handleDescriptionUpdate = useCallback(
      (columnId: string, description: string) => {
        if (!onColumnUpdate) return
        onColumnUpdate(columnId, table.id, { description })
      },
      [table.id, onColumnUpdate],
    )

    // Filter columns based on display mode (declared early — used in drag handler below)
    const visibleColumns = useMemo(() => {
      if (showMode === 'KEY_ONLY') {
        return columns.filter((c: Column) => c.isPrimaryKey || c.isForeignKey)
      }
      return columns
    }, [columns, showMode])

    // Keep a ref to visibleColumns so the pointermove handler can re-read rects
    // without capturing a stale closure value when columns change during drag
    const visibleColumnsRef = useRef(visibleColumns)
    useEffect(() => {
      visibleColumnsRef.current = visibleColumns
    }, [visibleColumns])

    // --- Raw pointer drag reorder ---
    // Compute which index the pointer is over given a clientY and column rects snapshot
    const computeTargetIndex = (clientY: number): number => {
      const rects = columnRectsRef.current
      if (rects.length === 0) return 0
      for (let i = 0; i < rects.length; i++) {
        if (clientY < rects[i].mid) return i
      }
      return rects.length - 1
    }

    const handleDragHandlePointerDown = useCallback(
      (e: React.PointerEvent, columnId: string) => {
        // Queue-full check BEFORE preventDefault so click behaves normally when rejected
        if (isQueueFullForTable?.(table.id)) {
          toast.warning(t('whiteboard.tableNode.slowDown'))
          return
        }

        e.preventDefault()
        e.stopPropagation()

        // Snapshot column row rects from the DOM right now (fresh viewport coords)
        const rowEls =
          columnRowsRef.current?.querySelectorAll<HTMLElement>('.column-row')
        if (rowEls) {
          columnRectsRef.current = Array.from(rowEls).map((el, i) => {
            const r = el.getBoundingClientRect()
            return {
              id: visibleColumns[i]?.id ?? '',
              top: r.top,
              bottom: r.bottom,
              mid: r.top + r.height / 2,
            }
          })
        }

        const dragIndex = visibleColumns.findIndex(
          (c: Column) => c.id === columnId,
        )

        preDragOrderRef.current = columns.map((c: Column) => c.id)
        preDragColumnsRef.current = [...columns]
        setActiveId(columnId)
        setOverIndex(dragIndex)
        setLocalDragging?.(table.id, true)
        // LizMeter #53 drag guard — a column-reorder drag starting must
        // never let its own mousedown later combine with an unrelated
        // double-click elsewhere within the double-press window.
        cancelEditPress()
        document.body.style.cursor = 'grabbing'
      },
      [
        table.id,
        columns,
        visibleColumns,
        isQueueFullForTable,
        setLocalDragging,
        cancelEditPress,
        t,
      ],
    )

    // Document-level pointermove/pointerup while a column drag is active
    useEffect(() => {
      if (!activeId) return

      // rAF handle is declared inside the effect so each effect instance has its own
      let frame: number | null = null

      const onMove = (e: PointerEvent) => {
        if (frame !== null) return
        frame = requestAnimationFrame(() => {
          frame = null
          // Re-read rects fresh in case canvas scrolled/zoomed since drag started
          const rowEls =
            columnRowsRef.current?.querySelectorAll<HTMLElement>('.column-row')
          if (rowEls && rowEls.length > 0) {
            columnRectsRef.current = Array.from(rowEls).map((el, i) => {
              const r = el.getBoundingClientRect()
              return {
                id: visibleColumnsRef.current[i]?.id ?? '',
                top: r.top,
                bottom: r.bottom,
                mid: r.top + r.height / 2,
              }
            })
          }
          const idx = computeTargetIndex(e.clientY)
          setOverIndex(idx)
        })
      }

      const onUp = (e: PointerEvent) => {
        document.body.style.cursor = ''
        const newOverIndex = computeTargetIndex(e.clientY)
        const oldIndex = preDragOrderRef.current.indexOf(activeId)
        setActiveId(null)
        setOverIndex(null)
        setLocalDraggingRef.current?.(table.id, false)

        const onColumnReorderNow = onColumnReorderRef.current
        const emitColumnReorderNow = emitColumnReorderRef.current
        const bumpReorderTickNow = bumpReorderTickRef.current
        if (!onColumnReorderNow || !emitColumnReorderNow || !bumpReorderTickNow)
          return

        let newOrder: Array<string> | null = null
        if (newOverIndex !== oldIndex && oldIndex >= 0) {
          const arr = [...preDragOrderRef.current]
          arr.splice(oldIndex, 1)
          arr.splice(newOverIndex, 0, preDragOrderRef.current[oldIndex])
          newOrder = arr
        }

        onColumnReorderNow({
          tableId: table.id,
          preDragOrder: preDragOrderRef.current,
          newOrder,
          preState: preDragColumnsRef.current,
          emitColumnReorder: emitColumnReorderNow,
          setNodes: () => {},
          bumpReorderTick: bumpReorderTickNow,
        })
      }

      const onCancel = () => {
        document.body.style.cursor = ''
        setActiveId(null)
        setOverIndex(null)
        setLocalDraggingRef.current?.(table.id, false)
        const onColumnReorderNow = onColumnReorderRef.current
        const emitColumnReorderNow = emitColumnReorderRef.current
        const bumpReorderTickNow = bumpReorderTickRef.current
        if (onColumnReorderNow && emitColumnReorderNow && bumpReorderTickNow) {
          onColumnReorderNow({
            tableId: table.id,
            preDragOrder: preDragOrderRef.current,
            newOrder: null,
            preState: preDragColumnsRef.current,
            emitColumnReorder: emitColumnReorderNow,
            setNodes: () => {},
            bumpReorderTick: bumpReorderTickNow,
          })
        }
      }

      document.addEventListener('pointermove', onMove)
      document.addEventListener('pointerup', onUp)
      document.addEventListener('pointercancel', onCancel)
      return () => {
        if (frame !== null) cancelAnimationFrame(frame)
        document.removeEventListener('pointermove', onMove)
        document.removeEventListener('pointerup', onUp)
        document.removeEventListener('pointercancel', onCancel)
        // If we unmount while drag is active (table deleted, route change, etc.), restore state
        if (activeId) {
          document.body.style.cursor = ''
          setLocalDraggingRef.current?.(table.id, false)
        }
      }
    }, [activeId, table.id])

    // Use CSS max-content so the browser measures actual rendered text width.
    // Character-count estimates are unreliable; max-content lets each column row
    // expand to its natural size. minWidth respects the user's manually-saved width.
    const minWidth = Math.max(220, table.width ?? 0)

    // --- Canvas mode: chrome-light DOM (tactical plan Phase 1) ---
    // CanvasNodeLayer already paints this table's header/columns/types/PK-FK
    // markers on <canvas>; this DOM node exists ONLY to carry the per-column
    // connection handles React Flow/edges require (createColumnHandleId is
    // the fragile, must-not-break anchor — see ColumnHandles.tsx). Width and
    // per-row heights come from the SAME sources CanvasNodeLayer draws from
    // (canvas-node-metrics.ts / canvas-node-geometry.ts) so a handle's
    // screen position always lands inside the row canvas actually painted.
    // The TableNodeContextMenu wrapper is kept (cheap, and right-click table
    // actions stay available); everything else — header text/buttons/
    // badges, ColumnRow bodies, AddColumnRow — is stripped.
    //
    // Tactical plan Phase 3 ("In-place DOM edit overlay") carves out one
    // exception: when this table IS the active edit overlay
    // (`editingTableId === table.id`), skip this branch entirely and fall
    // through to the full-DOM render below instead — it mounts at the same
    // React Flow node position, so the overlay appears exactly in place.
    // `!editingField` additionally keeps a table that just LOST the overlay
    // (switch/exit) on the full-DOM path for one more render, mirroring the
    // LOD per-column carve-out: the commit-on-exit effect above needs the
    // still-live ColumnRow/InlineNameEditor mounted to resolve an open edit
    // before this table is allowed to actually collapse to chrome-light.
    // Image export (tactical plan Phase 4, "export forces full DOM"):
    // forceFullDetail must bypass the chrome-light strip entirely, not just
    // the LOD collapse above — during export every table renders the
    // full-DOM path below (which ForceFullDetailContext already forces to
    // full detail), so the capture never shows an empty chrome-light box
    // (CanvasNodeLayer.tsx skips drawing during export too, for the same
    // reason — see that file's `forceFullDetail` early return).
    const isChromeLightTarget =
      isNotOverlayTarget && !editingField && !isRenamingName && !forceFullDetail

    if (isChromeLightTarget) {
      return (
        <TableNodeContextMenu
          onDeleteTable={handleRequestTableDelete}
          onFocusTable={() => onFocusTable?.(table.id)}
          onExportDdl={handleExportDdl}
          onPreviewRelations={() => onPreviewRelations?.(table.id)}
          areas={areas}
          tableId={table.id}
          tableName={table.name}
          onAddToArea={onAddToArea}
          onRemoveFromArea={onRemoveFromArea}
          // Note/Comment (tactical plan: canvas-table-affordances) — restore
          // the header note/comment affordances CanvasNodeLayer's glyphs
          // indicate but can't act on (canvas paints are inert to clicks).
          // Gated by the SAME permission each mirrors on the full-DOM header
          // (canEdit for note, canComment for comment) via prop presence —
          // TableNodeContextMenu only renders an item when its handler is
          // provided. Neither ever calls requestEdit: the table stays
          // canvas-drawn while the popover (rendered below, controlled by
          // `chromeLightPopover`) floats above it.
          // Clear any open field-note popover first (canvas-field-note-popover
          // exclusivity invariant) — the affordance effect resets across the
          // effect-driven path, but these context-menu setters bypass it, so
          // without this a canvas field-note + a menu-opened table note could
          // render open at once.
          onOpenNote={
            canEdit
              ? () => {
                  setChromeLightFieldNote(null)
                  setChromeLightPopover('note')
                }
              : undefined
          }
          onOpenComment={
            canComment
              ? () => {
                  setChromeLightFieldNote(null)
                  setChromeLightPopover('comment')
                }
              : undefined
          }
        >
          <div
            // `chrome-light` has no matching CSS rule yet — deliberate
            // future styling seam (e.g. a distinct look for the DOM-only
            // handle shell vs. the canvas-painted body) kept as a stable
            // hook so a later Phase 4 pass doesn't need to touch this
            // render path just to add one.
            className={`react-flow__node-erTable chrome-light ${selected ? 'selected' : ''} ${highlightClass}`}
            data-testid="table-node-chrome-light"
            data-table-name={table.name}
            style={{
              position: 'relative',
              width: `${chromeLightWidth}px`,
              height: `${chromeLightHeight}px`,
            }}
            // Header/body double-click → open the edit overlay on this
            // table with no field pre-selected (locked decision #1). Gated
            // on `canEdit` — viewers get no handler at all, so they never
            // get the overlay (locked decision #5). A column row's own
            // onDoubleClick below stops propagation so a column
            // double-click never ALSO fires this one.
            onDoubleClick={
              canEdit
                ? (e) =>
                    requestEdit(
                      table.id,
                      undefined,
                      isHeaderPress(e, chromeLightHeight)
                        ? 'tableName'
                        : undefined,
                    )
                : undefined
            }
            // LizMeter #53 fix — sibling mousedown feeding the retargeting-
            // immune double-press detector (see CanvasEditContextValue's
            // registerEditPress doc comment). Kept alongside the native
            // onDoubleClick above (idempotent together — see registerEditPress),
            // not a replacement for it.
            //
            // Guarded on `e.currentTarget.contains(e.target)` (Hermes-review-
            // equivalent finding, caught by e2e/canvas-comments.spec.ts):
            // TableNotePopover/CommentThreadPopover/ColumnNotePopover below
            // are React CHILDREN of this wrapper but their `PopoverContent`
            // portals to `document.body` (shadcn/ui's Popover always wraps in
            // `PopoverPrimitive.Portal`). React's synthetic event system
            // bubbles through the REACT tree, not the DOM tree, so a real
            // click inside an open popover (e.g. its "Reply"/"Comment"
            // button) still reaches this handler even though it is nowhere
            // near this wrapper in the actual DOM. Without this guard, two
            // such popover-internal clicks landing within
            // DOUBLE_PRESS_WINDOW_MS of each other register as a false
            // double-press on this table and call `requestEdit`, unmounting
            // the chrome-light branch (and the popover with it) mid-flow.
            // The `contains` check passes only for a mousedown whose real
            // DOM target is an actual descendant of this wrapper.
            onMouseDown={
              canEdit
                ? (e) => {
                    if (e.currentTarget.contains(e.target as Node)) {
                      registerEditPress(
                        table.id,
                        undefined,
                        isHeaderPress(e, chromeLightHeight)
                          ? 'tableName'
                          : undefined,
                      )
                    }
                  }
                : undefined
            }
          >
            {effectiveShowMode === 'TABLE_NAME' ? (
              // TABLE_NAME (or LOD-collapsed below LOD_ZOOM_THRESHOLD — see
              // `effectiveShowMode` above): canvas draws the header only (no
              // column rows), so every column's handles collapse into that
              // single header-height row instead of each getting its own
              // row — existing edges keep an anchor even though no column
              // row is individually drawn. See "Show-mode parity in canvas
              // render" (spec-delta). `column-row` class required for the
              // same hover-reveal reason as LodColumnRow above. No column
              // rows exist in this mode, so entry is header-only — the
              // wrapper's onDoubleClick above already covers it.
              <div
                className="column-row"
                style={{ position: 'relative', height: `${HEADER_H}px` }}
              >
                {columns.map((column: Column) => (
                  <ColumnHandles
                    key={column.id}
                    tableId={table.id}
                    columnId={column.id}
                  />
                ))}
              </div>
            ) : (
              <>
                {/* Header spacer — no handles, just reserves HEADER_H so the
                    first column row starts at the same y CanvasNodeLayer
                    draws it at. */}
                <div style={{ height: `${HEADER_H}px` }} />
                {chromeLightRowColumns.map((column: Column, index: number) => (
                  <LodColumnRow
                    key={column.id}
                    column={column}
                    tableId={table.id}
                    isLast={index === chromeLightRowColumns.length - 1}
                    onDoubleClick={
                      canEdit
                        ? () => requestEdit(table.id, column.id, 'name')
                        : undefined
                    }
                    onMouseDown={
                      canEdit
                        ? () => registerEditPress(table.id, column.id, 'name')
                        : undefined
                    }
                  />
                ))}
              </>
            )}

            {/* Note/Comment popovers (tactical plan: canvas-table-affordances)
                — controlled by chromeLightPopover, opened via the context
                menu items above (never by clicking these anchors directly:
                both render a zero-size PopoverAnchor here, since the chrome-
                light branch has no visible header DOM for a trigger button —
                CanvasNodeLayer paints over it). Radix portals PopoverContent
                to `body`, so it renders above the z-[1000] canvas layer,
                positioned over this table. Reuses the exact same popovers/
                handlers the full-DOM header uses (handleTableNoteSave /
                onCreateTableComment etc.) — critically, neither path calls
                requestEdit, so the table never leaves its canvas-drawn,
                chrome-light form while the popover is open. */}
            {canEdit && (
              <TableNotePopover
                description={table.description ?? null}
                onSave={handleTableNoteSave}
                open={chromeLightPopover === 'note'}
                onOpenChange={(open) => {
                  if (!open) setChromeLightPopover(null)
                }}
                anchorOnly
              />
            )}
            {canComment && (
              <CommentThreadPopover
                threads={commentThreads}
                canComment={canComment}
                currentUserId={currentUserId}
                canModerateComments={canModerateComments}
                onCreateThread={(body) =>
                  onCreateTableComment?.(table.id, body)
                }
                onReply={(parentId, body) => onReplyComment?.(parentId, body)}
                onEdit={(commentId, body) => onEditComment?.(commentId, body)}
                onDelete={(commentId) => onDeleteComment?.(commentId)}
                onResolve={(commentId, resolved) =>
                  onResolveComment?.(commentId, resolved)
                }
                open={chromeLightPopover === 'comment'}
                onOpenChange={(open) => {
                  if (!open) setChromeLightPopover(null)
                }}
              />
            )}
            {/* Field-note popover (tactical plan:
                canvas-field-note-popover) — opened by clicking the
                canvas-drawn field-note glyph (CanvasNodeLayer's capture-
                phase click handler → requestAffordance(tableId,
                'fieldnote', columnId)), NEVER by requestEdit — same
                canvas-native invariant TableNotePopover/CommentThreadPopover
                above rely on. Anchored beside the exact row the glyph was
                drawn over (HEADER_H + rowIndex*ROW_H + ROW_H/2), matching
                the editor-only gate the canvas glyph itself already applies
                (only an editor can ever fire this affordance). */}
            {canEdit && chromeLightFieldNote && fieldNoteIndex >= 0 && (
              <ColumnNotePopover
                description={
                  columns.find((c) => c.id === chromeLightFieldNote)
                    ?.description ?? null
                }
                onSave={(desc) =>
                  handleDescriptionUpdate(chromeLightFieldNote, desc)
                }
                open
                onOpenChange={(o) => {
                  if (!o) setChromeLightFieldNote(null)
                }}
                anchorOnly
                anchorStyle={{
                  position: 'absolute',
                  top: HEADER_H + fieldNoteIndex * ROW_H + ROW_H / 2,
                  right: 0,
                  width: 0,
                  height: 0,
                }}
              />
            )}
            {/* Screen-reader mirror of the canvas-painted relations panel
                (CanvasNodeLayer draws it as pixels, which assistive tech and
                e2e cannot read). Same content and order as the painted list:
                one entry per related edge, oriented from this table's side. */}
            {isRelationsPreviewOpen && (
              <div
                role="region"
                aria-label={t('whiteboard.relations.title')}
                data-testid="table-relations-panel"
                className="sr-only"
              >
                {relatedEdges.length === 0 ? (
                  <p>{t('whiteboard.relations.none')}</p>
                ) : (
                  <ul>
                    {relatedEdges.map((edge) => {
                      const rel = edge.data?.relationship
                      if (!rel) return null
                      const thisIsSource = rel.sourceTableId === table.id
                      const otherId = thisIsSource
                        ? rel.targetTableId
                        : rel.sourceTableId
                      const otherName = tableNameById.get(otherId)
                      if (!otherName) return null
                      const thisCol = thisIsSource
                        ? rel.sourceColumn
                        : rel.targetColumn
                      const otherCol = thisIsSource
                        ? rel.targetColumn
                        : rel.sourceColumn
                      return (
                        <li key={edge.id}>
                          {onJumpToTable ? (
                            <button
                              type="button"
                              data-testid="relations-panel-row"
                              onClick={() => onJumpToTable(otherId)}
                            >
                              {`${otherName}: ${table.name}.${thisCol.name} → ${otherName}.${otherCol.name}`}
                            </button>
                          ) : (
                            `${otherName}: ${table.name}.${thisCol.name} → ${otherName}.${otherCol.name}`
                          )}
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>
        </TableNodeContextMenu>
      )
    }

    return (
      <TableNodeContextMenu
        onDeleteTable={handleRequestTableDelete}
        onFocusTable={() => onFocusTable?.(table.id)}
        onExportDdl={handleExportDdl}
        onPreviewRelations={() => onPreviewRelations?.(table.id)}
        areas={areas}
        tableId={table.id}
        tableName={table.name}
        onAddToArea={onAddToArea}
        onRemoveFromArea={onRemoveFromArea}
      >
        <div
          className={`react-flow__node-erTable ${selected ? 'selected' : ''} ${highlightClass}`}
          data-table-name={table.name}
          style={{
            position: 'relative',
            width: 'max-content',
            minWidth: `${minWidth}px`,
            maxWidth: '500px',
            opacity: isActiveHighlighted || isHighlighted || selected ? 1 : 0.7,
            transition: 'opacity 0.2s, box-shadow 0.2s',
            boxShadow:
              isActiveHighlighted || selected
                ? '0 0 0 2px var(--rf-edge-stroke-selected)'
                : isHighlighted
                  ? '0 0 0 1px var(--rf-edge-stroke-selected)'
                  : undefined,
          }}
        >
          {/* Table Header */}
          <div
            className="table-header"
            ref={headerRef}
            style={{
              padding: '12px 16px',
              background: 'var(--rf-table-header-bg)',
              borderBottom: '1px solid var(--rf-table-border)',
              fontWeight: 600,
              fontSize: '14px',
              color: 'var(--rf-table-header-text)',
              position: 'relative',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
            onMouseEnter={() => {
              setIsHeaderHovered(true)
            }}
            onMouseLeave={() => {
              setIsHeaderHovered(false)
            }}
            // The whole header band opens the rename editor (the painted
            // canvas layout does the same); header buttons keep their own
            // double-click. stopPropagation keeps the wrapper's requestEdit
            // from also firing.
            onDoubleClick={
              canEdit
                ? (e) => {
                    if ((e.target as HTMLElement).closest('button')) return
                    e.stopPropagation()
                    setIsRenamingName(true)
                  }
                : undefined
            }
          >
            {isRenamingName ? (
              <InlineNameEditor
                value={table.name}
                onCommit={handleCommitRename}
                onCancel={handleCancelRename}
              />
            ) : (
              <span
                data-testid="table-name"
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  flex: 1,
                }}
                title={
                  canEdit ? t('whiteboard.tableNode.renameHint') : undefined
                }
              >
                {table.name}
              </span>
            )}

            {/* Header buttons container */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
              {/* Relations preview trigger — always visible, not gated by
                  canEdit (relations viewing is a read-only action, matches
                  the un-gated "Show relations" context-menu item). */}
              <button
                type="button"
                aria-label={
                  isRelationsPreviewOpen
                    ? t('whiteboard.tableNode.hideRelations', {
                        name: table.name,
                      })
                    : t('whiteboard.tableNode.showRelations', {
                        name: table.name,
                      })
                }
                aria-pressed={isRelationsPreviewOpen}
                data-testid="table-relations-trigger"
                title={
                  isRelationsPreviewOpen
                    ? t('whiteboard.tableNode.hideRelationsHint')
                    : t('whiteboard.tableNode.showRelationsHint')
                }
                onClick={(e) => {
                  e.stopPropagation()
                  onPreviewRelations?.(table.id)
                }}
                className="nodrag nowheel"
                style={{
                  opacity: 1,
                  flexShrink: 0,
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  padding: '2px',
                  display: 'flex',
                  alignItems: 'center',
                  color: isRelationsPreviewOpen
                    ? 'var(--rf-edge-stroke-selected)'
                    : 'var(--rf-table-header-text)',
                  transition: 'color 0.1s',
                }}
              >
                <Link2 size={14} />
              </button>

              {/* Comment badge (GH #110) — always visible when there are
                  unresolved threads (or on header hover otherwise), like the
                  relations trigger. Read-only viewers may still open it to
                  read/reply/resolve — comments are VIEWER+, not EDITOR+. */}
              {canComment && (
                <CommentThreadPopover
                  trigger={
                    <button
                      type="button"
                      aria-label={
                        unresolvedCommentCount > 0
                          ? t(
                              unresolvedCommentCount === 1
                                ? 'whiteboard.tableNode.unresolvedOne'
                                : 'whiteboard.tableNode.unresolvedOther',
                              {
                                count: unresolvedCommentCount,
                                name: table.name,
                              },
                            )
                          : t('whiteboard.tableNode.commentOn', {
                              name: table.name,
                            })
                      }
                      data-testid="table-comment-trigger"
                      className="nodrag nowheel relative flex items-center"
                      style={{
                        opacity:
                          unresolvedCommentCount > 0 || isHeaderHovered ? 1 : 0,
                        flexShrink: 0,
                        background: 'none',
                        border: 'none',
                        cursor: 'pointer',
                        padding: '2px',
                        color:
                          unresolvedCommentCount > 0
                            ? 'var(--rf-edge-stroke-selected)'
                            : 'var(--rf-table-header-text)',
                        transition: 'opacity 0.1s',
                      }}
                    >
                      <MessageCircle size={14} />
                      {unresolvedCommentCount > 0 && (
                        <span
                          className="absolute -right-1.5 -top-1.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-0.5 text-[9px] font-semibold text-white"
                          style={{
                            background:
                              'var(--rf-edge-stroke-selected, #6366f1)',
                          }}
                        >
                          {unresolvedCommentCount}
                        </span>
                      )}
                    </button>
                  }
                  threads={commentThreads}
                  canComment={canComment}
                  currentUserId={currentUserId}
                  canModerateComments={canModerateComments}
                  onCreateThread={(body) =>
                    onCreateTableComment?.(table.id, body)
                  }
                  onReply={(parentId, body) => onReplyComment?.(parentId, body)}
                  onEdit={(commentId, body) => onEditComment?.(commentId, body)}
                  onDelete={(commentId) => onDeleteComment?.(commentId)}
                  onResolve={(commentId, resolved) =>
                    onResolveComment?.(commentId, resolved)
                  }
                />
              )}

              {/* Table note trigger — table-level twin of the column note
                  popover. Distinct StickyNote icon (not the MessageCircle
                  thread button above). Gated by canEdit like the delete
                  button; view-only viewers get no editable affordance. */}
              {canEdit && (
                <TableNotePopover
                  description={table.description ?? null}
                  onSave={handleTableNoteSave}
                />
              )}

              {/* Table 中文名稱 trigger — sits beside the note trigger. */}
              {canEdit && onTableDisplayNameSave && (
                <TableDisplayNamePopover
                  displayName={table.displayName ?? null}
                  onSave={handleTableDisplayNameSave}
                />
              )}

              {/* Delete button — visible on header hover. View-only viewers
                  don't get this affordance at all (server also blocks it). */}
              {canEdit && (
                <button
                  type="button"
                  aria-label={t('whiteboard.tableNode.delete', {
                    name: table.name,
                  })}
                  onClick={(e) => {
                    e.stopPropagation()
                    handleRequestTableDelete()
                  }}
                  className="nodrag nowheel"
                  style={{
                    opacity: isHeaderHovered ? 1 : 0,
                    flexShrink: 0,
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    padding: '2px',
                    color: 'var(--rf-table-header-text)',
                    transition: 'opacity 0.1s',
                    fontSize: '16px',
                    lineHeight: 1,
                  }}
                >
                  ×
                </button>
              )}
            </div>
          </div>

          {/* Columns List — LOD-collapsed (GH #121) below LOD_ZOOM_THRESHOLD:
              still maps every column (handles must stay so edge routing/
              drag-to-connect keep working while zoomed out) but renders the
              minimal LodColumnRow instead of the full interactive ColumnRow. */}
          {showMode !== 'TABLE_NAME' && (
            <div
              ref={columnRowsRef}
              className="table-columns"
              style={{ position: 'relative' }}
            >
              {/* InsertionLine — shows drop position during drag (reorder
                  drag can't start while collapsed — no DragHandle rendered). */}
              {!isLodCollapsed && (
                <InsertionLine
                  visible={activeId !== null && overIndex !== null}
                  targetIndex={overIndex ?? 0}
                  rowHeight={COLUMN_ROW_HEIGHT}
                  prefersReducedMotion={prefersReducedMotion}
                />
              )}
              {visibleColumns.map((column: Column, index: number) => {
                // GH #121 data-loss fix: never LOD-collapse the row currently
                // mid-edit — see the resolveOpenEditOnLodCollapse effect
                // above for why this carve-out is required (a plain effect
                // alone runs too late to save the live, uncommitted input).
                const isEditingThisColumn = editingField?.columnId === column.id
                return isLodCollapsed && !isEditingThisColumn ? (
                  <LodColumnRow
                    key={column.id}
                    column={column}
                    tableId={table.id}
                    isLast={index === visibleColumns.length - 1}
                  />
                ) : (
                  <ColumnRow
                    key={column.id}
                    column={column}
                    tableId={table.id}
                    isLast={index === visibleColumns.length - 1}
                    editingField={editingField}
                    onStartEdit={handleStartEdit}
                    onCommitEdit={handleCommitEdit}
                    onCancelEdit={handleCancelEdit}
                    onToggleConstraint={handleToggleConstraint}
                    onDelete={handleDeleteColumn}
                    onDuplicate={handleDuplicateColumn}
                    onDescriptionUpdate={handleDescriptionUpdate}
                    onDetailsUpdate={
                      onColumnUpdate ? handleDetailsUpdate : undefined
                    }
                    edges={edges}
                    showMode={showMode}
                    isDraggingActive={activeId === column.id}
                    onDragHandlePointerDown={(e) =>
                      handleDragHandlePointerDown(e, column.id)
                    }
                  />
                )
              })}

              {/* Add Column Row — hidden for view-only viewers (server also
                  blocks the underlying createColumnsFn mutation) and while
                  LOD-collapsed (zoom in to add columns). */}
              {canEdit && !isLodCollapsed && (
                <AddColumnRow
                  existingColumns={columns}
                  onCreate={handleCreate}
                />
              )}
            </div>
          )}

          {/* Relations Panel — attached "drawer" shown via `r` shortcut / context menu.
              Renders regardless of showMode since related-table connections are
              independent of which columns are currently visible. */}
          {isRelationsPreviewOpen && (
            <TableRelationsPanel
              table={table}
              relatedEdges={relatedEdges}
              tableNameById={tableNameById}
              onJumpToTable={
                onJumpToTable ? (id: string) => onJumpToTable(id) : undefined
              }
            />
          )}

          {/* Delete Confirmation Dialog */}
          {deletingColumn && (
            <DeleteColumnDialog
              column={deletingColumn}
              affectedRelationships={affectedRelationships}
              onConfirm={handleConfirmDelete}
              onCancel={handleCancelDelete}
            />
          )}
        </div>
      </TableNodeContextMenu>
    )
  },
  (prev: TableNodeProps, next: TableNodeProps) => {
    // Custom memo comparator: allow re-renders when columns change, skip position-only changes
    if (prev.data.table !== next.data.table) return false
    if (prev.data.showMode !== next.data.showMode) return false
    if (prev.data.isActiveHighlighted !== next.data.isActiveHighlighted)
      return false
    if (prev.data.isHighlighted !== next.data.isHighlighted) return false
    if (prev.data.isRelationsPreviewOpen !== next.data.isRelationsPreviewOpen)
      return false
    if (prev.data.onPreviewRelations !== next.data.onPreviewRelations)
      return false
    if (prev.selected !== next.selected) return false
    if (prev.data.onColumnCreate !== next.data.onColumnCreate) return false
    if (prev.data.onColumnUpdate !== next.data.onColumnUpdate) return false
    if (prev.data.onColumnDelete !== next.data.onColumnDelete) return false
    if (prev.data.onColumnDuplicate !== next.data.onColumnDuplicate)
      return false
    if (prev.data.edges !== next.data.edges) return false
    if (prev.data.relationsEdges !== next.data.relationsEdges) return false
    if (prev.data.tableNameById !== next.data.tableNameById) return false
    if (prev.data.areas !== next.data.areas) return false
    if (prev.data.onAddToArea !== next.data.onAddToArea) return false
    if (prev.data.onRemoveFromArea !== next.data.onRemoveFromArea) return false
    if (prev.data.onRequestTableDelete !== next.data.onRequestTableDelete)
      return false
    if (prev.data.onFocusTable !== next.data.onFocusTable) return false
    if (prev.data.onJumpToTable !== next.data.onJumpToTable) return false
    if (prev.data.onExportDdl !== next.data.onExportDdl) return false
    if (prev.data.onColumnReorder !== next.data.onColumnReorder) return false
    if (prev.data.emitColumnReorder !== next.data.emitColumnReorder)
      return false
    if (prev.data.isQueueFullForTable !== next.data.isQueueFullForTable)
      return false
    if (prev.data.setLocalDragging !== next.data.setLocalDragging) return false
    if (prev.data.bumpReorderTick !== next.data.bumpReorderTick) return false
    if (prev.data.commentThreads !== next.data.commentThreads) return false
    if (prev.data.canComment !== next.data.canComment) return false
    if (prev.data.currentUserId !== next.data.currentUserId) return false
    if (prev.data.canModerateComments !== next.data.canModerateComments)
      return false
    if (prev.data.onCreateTableComment !== next.data.onCreateTableComment)
      return false
    if (prev.data.onReplyComment !== next.data.onReplyComment) return false
    if (prev.data.onEditComment !== next.data.onEditComment) return false
    if (prev.data.onDeleteComment !== next.data.onDeleteComment) return false
    if (prev.data.onResolveComment !== next.data.onResolveComment) return false
    if (prev.data.onTableNoteSave !== next.data.onTableNoteSave) return false
    if (prev.data.onTableRename !== next.data.onTableRename) return false
    if (prev.data.onTableDisplayNameSave !== next.data.onTableDisplayNameSave)
      return false
    return true
  },
)

TableNode.displayName = 'TableNode'
