import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  SelectionMode,
  useEdgesState,
  useNodesInitialized,
  useNodesState,
  useReactFlow,
  useStore,
  useStoreApi,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import '@/styles/react-flow-theme.css'

import { CardinalityMarkerDefs } from './CardinalityMarkerDefs'
import { ConnectorMarkerDefs } from './ConnectorMarkerDefs'
import { ShapeDrawOverlay } from './ShapeDrawOverlay'
import { CanvasNodeLayer } from './CanvasNodeLayer'
import { EdgeLabelTopLayer } from './EdgeLabelTopLayer'
import type { MouseEvent as ReactMouseEvent } from 'react'
import type {
  FitViewOptions,
  IsValidConnection,
  Node,
  NodeMouseHandler,
  OnBeforeDelete,
  OnConnect,
  OnConnectStart,
  OnEdgesChange,
  OnEdgesDelete,
  OnNodeDrag,
  OnNodesChange,
  OnNodesDelete,
  OnReconnect,
  ReactFlowState,
} from '@xyflow/react'
import type {
  AreaNodeType,
  CommentNodeType,
  ConnectorEdgeType,
  ExternalTableNodeType,
  RelationshipEdgeType,
  ShapeNodeType,
  TableNodeType,
} from '@/lib/react-flow/types'
import type { DrawGestureTool, ToolMode } from '@/lib/react-flow/tool-mode'
import type {
  AffordanceRequest,
  InitialEditingField,
} from '@/lib/react-flow/canvas-mode'
import type { RouteGeometry } from '@/lib/react-flow/edge-route-pass'
import type { Rect } from '@/lib/react-flow/edge-label-placement'
import { isDrawGestureTool } from '@/lib/react-flow/tool-mode'
import { useSpaceHeld } from '@/hooks/use-space-held'
import {
  buildParentIndex,
  toAbsolute,
  toAbsoluteNodes,
  toRelative,
} from '@/lib/react-flow/node-nesting'
import {
  CanvasEditContext,
  CanvasModeContext,
  DOUBLE_PRESS_WINDOW_MS,
} from '@/lib/react-flow/canvas-mode'
import {
  createColumnHandleId,
  parseColumnHandleId,
} from '@/lib/react-flow/edge-routing'
import { recalculateEdgeRouting } from '@/lib/react-flow/edge-bundles'
import { nodeObstacleRect } from '@/lib/react-flow/edge-label-placement'
import { carryRoutes } from '@/lib/react-flow/edge-route-pass'
import { perfTracker } from '@/lib/perf/perf-tracker'
import { edgeTypes, nodeTypes } from '@/lib/react-flow/node-types'
import { REFERENCE_DRAG_MIME } from '@/components/whiteboard/Toolbar'
import {
  calculateEdgeHighlighting,
  calculateHighlighting,
  filterValidEdges,
  getDirectlyRelatedTableIds,
} from '@/lib/react-flow/highlighting'
import { VIEWPORT_CONSTRAINTS } from '@/lib/react-flow/viewport'

/**
 * Stable empty default for the `areaNodes` prop. Using `[]` directly as a
 * default parameter value creates a new array identity on every render when
 * the prop is omitted, which defeats the `areaNodes` dependency in the resync
 * effect below and causes an infinite render loop (GH #112). This module-level
 * constant keeps the identity stable across renders.
 */
const EMPTY_AREA_NODES: Array<AreaNodeType> = []

/**
 * Stable empty edge array for the perf edge-ablation path (GH #142) — a fresh
 * `[]` per render would give `<ReactFlow edges>` a new identity every frame.
 */
const EMPTY_EDGES: Array<RelationshipEdgeType> = []

/**
 * Stable empty default for the `commentNodes` prop (GH #110) — same rationale
 * as EMPTY_AREA_NODES above.
 */
const EMPTY_COMMENT_NODES: Array<CommentNodeType> = []

/**
 * Stable empty defaults for the `shapeNodes`/`connectorEdges` props (Phase 1:
 * shapes-and-connectors) — same rationale as EMPTY_AREA_NODES above.
 */
const EMPTY_EXTERNAL_TABLE_NODES: Array<ExternalTableNodeType> = []
const EMPTY_SHAPE_NODES: Array<ShapeNodeType> = []
const EMPTY_CONNECTOR_EDGES: Array<ConnectorEdgeType> = []

/**
 * Stable reference for `<ReactFlow defaultEdgeOptions>` (GH #121 perf,
 * stable-reference audit). An inline object literal here would be a new
 * identity every render, one of several unstable props that can defeat
 * React Flow's own internal memoization independent of node count — part of
 * why interaction already stutters well under 30 tables.
 */
const DEFAULT_EDGE_OPTIONS = {
  type: 'relationship' as const,
  animated: false,
}

/**
 * Stable reference for `<ReactFlow deleteKeyCode>` (same rationale as
 * DEFAULT_EDGE_OPTIONS above) — an inline array literal is a new identity
 * every render.
 */
const DELETE_KEY_CODES = ['Delete', 'Backspace']

/**
 * Node-count threshold above which `onlyRenderVisibleElements` (viewport
 * culling) turns on (GH #121 perf, opt #2). Off below this so small/typical
 * boards (including TableFocusOverlay's own nested canvas, which never has
 * more than a handful of nodes) never pay the culling tradeoff — edges whose
 * both endpoints are off-screen are culled with it on. Tunable; set during
 * profiling.
 */
const VIEWPORT_CULLING_NODE_THRESHOLD = 150

/**
 * The one predicate that owns EVERY connection rule (tech-spec §4): the
 * column-handle table-to-table rule, the shape-to-shape rule (no
 * self-connectors, no line-kind endpoint), and — LizMeter #83 — cross-file
 * reference nodes as table-like endpoints.
 *
 * Exported and pure so it can be unit-tested directly, the same way
 * `computeRelationshipDeleteVeto` is. A reference node is a DiagramTable row
 * with stub columns, so a relationship to it is storable and is the whole
 * point of the feature; two reference nodes, though, both describe tables
 * that live elsewhere, so a relationship between them would belong to
 * neither this file nor theirs.
 */
/** The `kind` of a shape node, or undefined for any other node type. */
function shapeKindOf(node: unknown): string | undefined {
  const data = (node as { data?: { shape?: { kind?: string } } }).data
  return data?.shape?.kind
}

export function computeConnectionValidity(input: {
  sourceId: string
  targetId: string
  sourceType?: string
  targetType?: string
  sourceHandle?: string | null
  targetHandle?: string | null
  sourceShapeKind?: string
  targetShapeKind?: string
}): boolean {
  const tableLike = (type: string | undefined) =>
    type === 'table' || type === 'externalTable'

  if (tableLike(input.sourceType) && tableLike(input.targetType)) {
    if (
      input.sourceType === 'externalTable' &&
      input.targetType === 'externalTable'
    ) {
      return false
    }
    return (
      parseColumnHandleId(input.sourceHandle ?? '') !== null &&
      parseColumnHandleId(input.targetHandle ?? '') !== null
    )
  }

  if (input.sourceType === 'shape' && input.targetType === 'shape') {
    if (input.sourceId === input.targetId) return false
    return input.sourceShapeKind !== 'line' && input.targetShapeKind !== 'line'
  }

  return false // every mixed pair, both directions
}

/**
 * Pure decision function behind `onBeforeDelete`'s relationship-delete veto
 * (2026-08-31 tactical plan, Part A / D-12). `onBeforeDelete` below delegates
 * to this function rather than reimplementing the same branches, so this is
 * the exact logic that runs in the app — not a parallel copy that could
 * silently drift from it.
 *
 * Exported for direct unit testing: Playwright has no clean seam to sever
 * the whiteboard's live Socket.IO connection mid-test (see the gap noted on
 * relationship-deletion.spec.ts's e2e test), so this predicate is the
 * fallback coverage the tactical plan calls for instead of a live-disconnect
 * e2e.
 *
 * - When `canPersistRelationshipDelete` is true, nothing is vetoed and no
 *   refusal fires.
 * - Otherwise, edges of type 'connector' pass through; every other edge
 *   (relationship edges) is stripped from the batch.
 * - A refusal should be surfaced ONLY when a delete handler was actually
 *   wired (`hasRelationshipDeleteHandler`) AND the batch contained at least
 *   one relationship edge — the no-handler case (TableFocusOverlay's nested
 *   canvas) stays silent, as it does today.
 */
export function computeRelationshipDeleteVeto<
  T extends { type?: string },
>(params: {
  deletedEdges: Array<T>
  canPersistRelationshipDelete: boolean
  hasRelationshipDeleteHandler: boolean
}): { edges: Array<T>; shouldNotifyRefusal: boolean } {
  const {
    deletedEdges,
    canPersistRelationshipDelete,
    hasRelationshipDeleteHandler,
  } = params
  if (canPersistRelationshipDelete) {
    return { edges: deletedEdges, shouldNotifyRefusal: false }
  }
  const hadRelationshipEdge = deletedEdges.some(
    (edge) => edge.type !== 'connector',
  )
  return {
    edges: deletedEdges.filter((edge) => edge.type === 'connector'),
    shouldNotifyRefusal: hadRelationshipEdge && hasRelationshipDeleteHandler,
  }
}

/**
 * LizMeter #83 tactical fix (2026-09-10) — "focusTable jump does not zoom to
 * the table". Pure decision for the initial-mount focus effect, extracted
 * (same pattern as `computeConnectionValidity` /
 * `computeRelationshipDeleteVeto` above) so the ORDERING fix — the exact
 * thing the bug was — is unit-testable without needing to render the full
 * `<ReactFlow>` tree, which jsdom cannot do for this component (no layout
 * engine).
 *
 * The effect that calls this is gated on `nodesInitialized` for the same
 * reason the edge re-routing effect a few hundred lines below it is: the
 * built-in mount `fitView` this replaces only ever ran against MEASURED
 * nodes too, so gating any earlier just reproduces the original no-op bug
 * under a different name (see the tactical plan's Root Cause).
 */
export type InitialFocusDecision =
  { kind: 'skip' } | { kind: 'focus'; targetId: string } | { kind: 'fallback' }

export function computeInitialFocusDecision(params: {
  /** `initialFocusTableIdRef.current` — latched at mount, see that ref's comment. */
  targetId: string | null
  /** React Flow's own "nodes are measured" signal. */
  nodesInitialized: boolean
  /** `initialFocusAppliedRef.current` — this effect fires at most once. */
  alreadyApplied: boolean
  /** Every node id currently in the canvas's `nodes` state. */
  nodeIds: Array<string>
}): InitialFocusDecision {
  const { targetId, nodesInitialized, alreadyApplied, nodeIds } = params
  if (!nodesInitialized || alreadyApplied || !targetId) {
    return { kind: 'skip' }
  }
  if (nodeIds.includes(targetId)) {
    return { kind: 'focus', targetId }
  }
  // Step 4 fallback — deleted table, hand-edited URL, or a link to a table
  // on a different board. Without this, suppressing the built-in whole-board
  // fit (see the `fitView` JSX prop below) would leave a stale link sitting
  // at React Flow's raw default viewport with NO fit at all — a regression
  // the pre-fix code never had (the built-in fit always ran).
  return { kind: 'fallback' }
}

/**
 * The search palette's ad hoc focus decision — deliberately UNTOUCHED by the
 * LizMeter #83 tactical fix (2026-09-10), extracted here (same pattern as
 * `computeInitialFocusDecision` above) purely so its "no regression"
 * contract — duration 300, not 0; fires on every positive token bump, not
 * once — is unit-testable and provably unchanged.
 */
export type SearchFocusDecision =
  | { kind: 'skip' }
  | { kind: 'focus'; targetId: string; duration: number; maxZoom: number }

export function computeSearchFocusDecision(params: {
  focusRequestToken: number
  focusRequestTableId: string | null
}): SearchFocusDecision {
  const { focusRequestToken, focusRequestTableId } = params
  // token 0 is the initial value and must never trigger a jump on mount.
  if (focusRequestToken <= 0 || !focusRequestTableId) {
    return { kind: 'skip' }
  }
  return {
    kind: 'focus',
    targetId: focusRequestTableId,
    duration: 300,
    maxZoom: 1.2,
  }
}

/**
 * ReactFlowCanvas Props
 */
export interface ReactFlowCanvasProps {
  /** Initial nodes (tables) */
  initialNodes?: Array<TableNodeType>
  /** Initial edges (relationships) */
  initialEdges?: Array<RelationshipEdgeType>
  /**
   * Subject-area nodes (GH #106), kept separate from table nodes. Rendered
   * BEHIND tables; their move is persisted via onAreaDragStop and their resize
   * via the node's own `data.onResize`. They never enter the table
   * highlighting / edge-routing pipeline.
   */
  areaNodes?: Array<AreaNodeType>
  /**
   * Persist an area move (drag stop) — receives the area id, its new
   * top-left position, and the member tables that were translated along
   * with it (movable-container grouping, GH #106 bugfix). `movedMembers` is
   * empty when the area has no members.
   */
  onAreaDragStop?: (
    areaId: string,
    positionX: number,
    positionY: number,
    movedMembers: Array<{ id: string; positionX: number; positionY: number }>,
  ) => void
  /**
   * Delete an area (Delete/Backspace on a selected area node, or the ×
   * button). Fired from `onNodesDelete` for deleted nodes of type 'area';
   * table nodes are never included (they are marked `deletable: false` so
   * the native delete flow never bypasses the table confirmation dialog).
   */
  onAreaDelete?: (areaId: string) => void
  /**
   * Free-canvas-point comment pin nodes (GH #110), kept separate from table
   * nodes like areaNodes. Rendered ON TOP of tables (small markers, always
   * clickable); non-draggable/non-deletable — see the node-level flags set
   * where these are built in ReactFlowWhiteboard.
   */
  commentNodes?: Array<CommentNodeType>
  /**
   * Shape nodes (Phase 1: shapes-and-connectors), kept separate from table
   * nodes like areaNodes. Rendered behind tables, above areas (tech-spec §5).
   */
  shapeNodes?: Array<ShapeNodeType>
  /**
   * Cross-file table reference nodes (LizMeter #83). Kept separate from table
   * nodes for the same reason areas and shapes are: they render through a
   * different `nodeTypes` entry and must not pass through the table-node
   * handlers, which assume an editable local table.
   */
  externalTableNodes?: Array<ExternalTableNodeType>
  /**
   * A "Reference" item was dropped on the canvas (LizMeter #83). Receives the
   * drop point already converted to FLOW coordinates, so the caller can open
   * the picker and place the node exactly where it landed.
   */
  onReferenceDrop?: (point: { x: number; y: number }) => void
  /**
   * A reference node finished being dragged (LizMeter #83). It is a
   * DiagramTable row, so the caller persists it through the same table-move
   * path an ordinary table uses.
   */
  onReferenceDragStop?: (
    tableId: string,
    positionX: number,
    positionY: number,
  ) => void
  /**
   * Connector edges (Phase 1) — merged with the relationship `edges` prop.
   * Geometry is derived at render time, never stored (FR-031a).
   */
  connectorEdges?: Array<ConnectorEdgeType>
  /**
   * Persist a shape (or multi-selected shapes) drag-stop — one entry per
   * dragged shape, so the caller can emit exactly N `shape:update`s at
   * drag-stop, never per-frame (tech-spec §10).
   */
  onShapeDragStop?: (
    shapes: Array<{ id: string; positionX: number; positionY: number }>,
  ) => void
  /**
   * Delete a shape (Delete/Backspace on a selected shape node). Fired from
   * `onNodesDelete` for deleted nodes of type 'shape' — cascades to attached
   * connectors server-side (FR-018).
   */
  onShapeDelete?: (shapeId: string) => void
  /**
   * Delete a connector (M1) — Delete/Backspace on a selected connector edge.
   * Fired from `onEdgesDelete`, filtered on `edge.type === 'connector'` so
   * relationship-edge behaviour is untouched.
   */
  onConnectorDelete?: (connectorId: string) => void
  /**
   * Delete a relationship (GH: "deleted relation line comes back"). Fired
   * from `onEdgesDelete` for edges that are NOT connectors, so pressing
   * Delete/Backspace on a selected relationship edge takes the SAME path as
   * RelationshipEdge's own hover delete button (useRelationshipMutations ->
   * socket `relationship:delete`). Without this the key removed the edge
   * from React Flow's local state only; the row survived in the database and
   * the next `initialNodes` change (any table drag) resurrected the line via
   * the initialEdges resync effect below.
   */
  onRelationshipDelete?: (relationshipId: string) => void
  /**
   * Live connectivity signal for relationship deletes (symptom 1 fix,
   * 2026-08-31 tactical plan). React Flow applies a Delete-key removal to
   * its own store BEFORE `onEdgesDelete` runs, so a handler merely being
   * wired is not enough to prove the removal can actually persist — the
   * whiteboard socket also has to be connected right now. Defaults to
   * `false` so a caller that never passes this prop fails safe instead of
   * silently reproducing the resurrection bug.
   */
  canDeleteRelationships?: boolean
  /**
   * Fired once per vetoed batch (not once per edge) when `onBeforeDelete`
   * refuses a relationship delete because `canDeleteRelationships` is
   * false. NOT fired for the no-handler case (TableFocusOverlay's nested
   * canvas, which passes no `onRelationshipDelete` at all) — that veto
   * stays silent, as it does today.
   */
  onRelationshipDeleteRefused?: () => void
  /**
   * The canvas-wide tool mode (D-1). When a draw gesture tool is armed
   * (`isDrawGestureTool(activeTool)` — the five shape tools plus `'area'`),
   * mounts `<ShapeDrawOverlay>` inside the wrapper (H1: the overlay is
   * pointer-events:none and runs its gesture from capture-phase listeners on
   * the wrapper — see that component).
   */
  activeTool?: ToolMode
  /** Fires once per completed draw gesture (tech-spec §8). */
  onDrawCommit?: (
    kind: DrawGestureTool,
    rect: { x: number; y: number; width: number; height: number },
    drag: { startX: number; startY: number; endX: number; endY: number },
  ) => void
  /** Fires on every abnormal/idle-armed draw termination that disarms to `select`. */
  onDrawDisarm?: () => void
  /** Callback when nodes change (position, selection, etc.) */
  onNodesChange?: OnNodesChange<TableNodeType>
  /** Reports the current heterogeneous React Flow node selection. */
  onSelectionChange?: (
    nodes: Array<TableNodeType | ExternalTableNodeType>,
  ) => void
  /** Callback when edges change */
  onEdgesChange?: OnEdgesChange<RelationshipEdgeType>
  /** Callback when connection is created */
  onConnect?: OnConnect
  /**
   * Callback when the end of a relationship line is dragged onto another
   * handle. Omitted = lines are not reconnectable (focus overlay, share view).
   */
  onReconnect?: OnReconnect<RelationshipEdgeType>
  /** Callback when node drag stops (position update) */
  onNodeDragStop?: OnNodeDrag<TableNodeType>
  /** Whether nodes are draggable */
  nodesDraggable?: boolean
  /**
   * Whether nodes and edges can be selected and connected. False is the
   * locked state: nothing is selectable or connectable, while pan and zoom
   * stay live. The caller also withholds drag, resize and delete.
   */
  interactive?: boolean
  /** Whether canvas panning on drag is enabled */
  panOnDrag?: boolean
  /** Whether to show minimap */
  showMinimap?: boolean
  /** Whether to show controls */
  showControls?: boolean
  /** Whether to show background pattern */
  showBackground?: boolean
  /** Fit view options for initial render */
  fitViewOptions?: FitViewOptions
  /** Additional className */
  className?: string
  /**
   * Opt into the perf edge-ablation toggle (GH #142). When true, this canvas
   * drops ALL relationship edges while the tracker's `hideEdges` flag is on,
   * so pan/zoom cost can be attributed to the SVG edge layer. Only the main
   * whiteboard canvas passes this; TableFocusOverlay's nested canvas leaves it
   * false so ablating the main board never blanks the overlay's edges.
   */
  enableEdgeAblation?: boolean
  /** Callback when a node is clicked — receives the node id */
  onNodeClick?: (nodeId: string, event: ReactMouseEvent) => void
  /**
   * ID of the table whose relations panel is currently open (if any) —
   * threaded into calculateHighlighting so that table's node wrapper gets
   * the top z-index tier (its attached panel must render above every other
   * node/edge, regardless of neighbor hover/selection state).
   */
  relationsPreviewTableId?: string | null
  /**
   * Callback fired when the pane (empty canvas) is clicked. Receives the
   * native mouse event so callers can derive a flow position (e.g.
   * `screenToFlowPosition`) — used by the free-point comment placement tool
   * (GH #110).
   */
  onPaneClick?: (event: ReactMouseEvent) => void
  /**
   * External "select this table" entry point for the Cmd/Ctrl+K search
   * palette. When `focusRequestToken` changes to a positive value, the canvas
   * pans/zooms to `focusRequestTableId` and marks it active-highlighted. The
   * token (rather than the id alone) lets the same table be re-selected.
   */
  focusRequestTableId?: string | null
  /** Monotonic token that triggers a focus request when it increments. */
  focusRequestToken?: number
  /**
   * When true, the minimap renders as an enlarged, centered overlay with a
   * focus ring and a dim backdrop — driven by the `m` shortcut wired in the
   * parent (`ReactFlowWhiteboard`). Sizing/positioning come from the
   * `minimap-focused` CSS class.
   */
  minimapExpanded?: boolean
  /**
   * Called when the focused minimap should collapse — fired by clicking the dim
   * backdrop. Keyboard collapse (`m`/`Escape`) is handled by the parent's hook.
   */
  onMinimapCollapse?: () => void
  /**
   * The shape currently holding keyboard-traversal focus (FR-019a), or
   * `null`. Applied as a direct DOM class toggle on the target's own
   * `.react-flow__node-shape` wrapper — same bypass-React-render pattern as
   * the GH #121 hover-highlight and GH #138 jump-pulse mechanisms above,
   * deliberately NOT threaded through `shapeNodes[].data` (that prop is
   * fully resynced into React Flow's controlled node state on every
   * `shapes`/`canEdit`/etc. change, which would silently clear the live
   * mouse/keyboard SELECTION every time focus moves — see
   * ReactFlowWhiteboard's traversal effect comment for the full reasoning).
   */
  keyboardFocusedShapeId?: string | null
  /**
   * Initial-mount focus target (LizMeter #83 tactical fix, 2026-09-10) —
   * distinct from `focusRequestTableId`/`focusRequestToken` above, which
   * drive the search palette's AD HOC jump. This is the board's own
   * `?focusTable=` arrival: React Flow's built-in mount `fitView` is
   * suppressed whenever this is set (see the `fitView` prop below), and the
   * FIRST paint becomes the focus fit instead of a whole-board fit followed
   * by a race against an early, unmeasured focus fit. Read once, at mount,
   * into a ref — see `initialFocusTableIdRef` — so a later URL strip
   * (parent clears this prop once the focus lands) cannot retrigger it.
   */
  initialFocusTableId?: string | null
  /**
   * Fired exactly once, after the initial-mount focus target either lands
   * (fitView on the target) or falls back (target absent — plain
   * whole-board fitView). The parent uses this to strip `?focusTable=` from
   * the URL only once arrival is certain, per Decision 2. Never fired when
   * `initialFocusTableId` is unset.
   */
  onInitialFocusApplied?: () => void
}

/**
 * ReactFlowCanvas - Main wrapper component for React Flow-based ER diagram rendering
 * Replaces the Konva Canvas component with React Flow
 *
 * @example
 * ```tsx
 * <ReactFlowCanvas
 *   initialNodes={nodes}
 *   initialEdges={edges}
 *   nodesDraggable={true}
 *   showControls={true}
 *   showMinimap={true}
 * />
 * ```
 */
/**
 * One number over every table's rendered size, read from the store so it
 * follows a resize the `nodes` state has not caught up with. The store notifies
 * on every drag frame, so this builds no string: it folds the table count and
 * each width and height into one 32-bit hash. Null while any table is
 * unmeasured.
 */
function selectTableSizeKey(s: ReactFlowState): number | null {
  let hash = 2166136261
  let count = 0
  for (const n of s.nodeLookup.values()) {
    if (n.type !== 'table' && n.type !== 'externalTable') continue
    if (n.hidden) continue
    const { width, height } = n.measured
    if (!width || !height) return null
    hash = Math.imul(hash ^ Math.round(width * 4), 16777619)
    hash = Math.imul(hash ^ Math.round(height * 4), 16777619)
    count++
  }
  return Math.imul(hash ^ count, 16777619) >>> 0
}

export function ReactFlowCanvas({
  initialNodes = [],
  initialEdges = [],
  areaNodes = EMPTY_AREA_NODES,
  onAreaDragStop,
  onAreaDelete,
  commentNodes = EMPTY_COMMENT_NODES,
  shapeNodes = EMPTY_SHAPE_NODES,
  externalTableNodes = EMPTY_EXTERNAL_TABLE_NODES,
  onReferenceDrop,
  onReferenceDragStop,
  connectorEdges = EMPTY_CONNECTOR_EDGES,
  onShapeDragStop,
  onShapeDelete,
  onConnectorDelete,
  onRelationshipDelete,
  canDeleteRelationships = false,
  onRelationshipDeleteRefused,
  activeTool = 'select',
  onDrawCommit,
  onDrawDisarm,
  onNodesChange: onNodesChangeProp,
  onSelectionChange,
  onEdgesChange: onEdgesChangeProp,
  onConnect,
  onReconnect,
  onNodeDragStop: onNodeDragStopProp,
  onNodeClick: onNodeClickProp,
  nodesDraggable = true,
  interactive = true,
  panOnDrag = true,
  showMinimap = false,
  showControls = true,
  showBackground = true,
  fitViewOptions,
  className = '',
  enableEdgeAblation = false,
  relationsPreviewTableId = null,
  onPaneClick: onPaneClickProp,
  focusRequestTableId = null,
  focusRequestToken = 0,
  minimapExpanded = false,
  onMinimapCollapse,
  keyboardFocusedShapeId = null,
  initialFocusTableId = null,
  onInitialFocusApplied,
}: ReactFlowCanvasProps) {
  // Perf tracker (GH #121 follow-up): count canvas re-renders during a
  // recording session. First-line `if (!isRecording) return` inside makes this
  // a no-op when the tracker is off (PT-7).
  perfTracker.incRender()

  const [nodes, setNodes, handleNodesChange] =
    useNodesState<TableNodeType>(initialNodes)
  const [edges, setEdges, handleEdgesChange] =
    useEdgesState<RelationshipEdgeType>(initialEdges)

  // Area (subject-area) nodes live in their own state so they never touch the
  // table highlighting / edge-routing pipeline. They are merged into the single
  // <ReactFlow nodes> array (areas FIRST → rendered behind tables).
  const [areaNodesState, setAreaNodesState, handleAreaNodesChange] =
    useNodesState<AreaNodeType>(areaNodes)
  useEffect(() => {
    setAreaNodesState(areaNodes)
  }, [areaNodes, setAreaNodesState])
  const areaIdSet = useMemo(
    () => new Set(areaNodesState.map((a) => a.id)),
    [areaNodesState],
  )

  // Area nesting (todo #55 follow-up): tableId -> the area node that OWNS it.
  // A member table is a real React Flow child of its area, so the area drags
  // its members structurally instead of the app translating each one per frame.
  //
  // Built from the `areaNodes` PROP, deliberately NOT from `areaNodesState`.
  // `areaNodesState` is React Flow's live drag state: it changes on every frame
  // of an area drag, and re-deriving children from a moving parent mid-drag
  // would re-anchor them every frame and pin them in place — the exact bug this
  // nesting is meant to remove. The prop only changes when the parent commits a
  // real area change (create, membership, a finished move), which is precisely
  // when children DO need re-anchoring.
  const parentIndex = useMemo(
    () =>
      buildParentIndex(
        areaNodes.map((a) => ({
          id: a.id,
          positionX: a.data.area.positionX,
          positionY: a.data.area.positionY,
          memberTableIds: a.data.area.memberTableIds,
        })),
      ),
    [areaNodes],
  )
  // Read inside drag callbacks that must not re-subscribe every time an area
  // moves — see `onNodeDragStop`'s conversion back to absolute.
  const parentIndexRef = useRef(parentIndex)
  parentIndexRef.current = parentIndex

  // Comment pin nodes (GH #110) — same separate-state pattern as areas, but
  // rendered ON TOP of tables (merged last) since they are small clickable
  // markers, not background regions.
  const [commentNodesState, setCommentNodesState, handleCommentNodesChange] =
    useNodesState<CommentNodeType>(commentNodes)
  useEffect(() => {
    setCommentNodesState(commentNodes)
  }, [commentNodes, setCommentNodesState])
  const commentIdSet = useMemo(
    () => new Set(commentNodesState.map((c) => c.id)),
    [commentNodesState],
  )

  // Cross-file reference nodes (LizMeter #83) — same separate-state pattern
  // as areas/shapes/comments. They need their OWN controlled state, not a
  // plain prop: React Flow's node changes (drag, selection) must be applied
  // somewhere, and routing them into the table pipeline would drop them —
  // a reference node would then snap back the moment you let go of it.
  const [
    externalTableNodesState,
    setExternalTableNodesState,
    handleExternalTableNodesChange,
  ] = useNodesState<ExternalTableNodeType>(externalTableNodes)
  useEffect(() => {
    setExternalTableNodesState(externalTableNodes)
  }, [externalTableNodes, setExternalTableNodesState])
  const externalTableIdSet = useMemo(
    () => new Set(externalTableNodesState.map((n) => n.id)),
    [externalTableNodesState],
  )
  // The stub column ids a reference node owns. They belong to no `table`
  // node, so `filterValidEdges` has to be told about them or it discards
  // every relationship drawn to a reference (LizMeter #83).
  const externalColumnIds = useMemo(
    () => externalTableNodes.flatMap((n) => n.data.columns.map((c) => c.id)),
    [externalTableNodes],
  )

  // Shape nodes (Phase 1: shapes-and-connectors) — same separate-state
  // pattern as areas. Rendered BEHIND tables, ABOVE areas (tech-spec §5).
  const [shapeNodesState, setShapeNodesState, handleShapeNodesChange] =
    useNodesState<ShapeNodeType>(shapeNodes)
  useEffect(() => {
    // Preserve the live `selected` flag across a resync, UNCONDITIONALLY
    // (B2, Hermes code review — this is the fixed version of a merge that
    // was itself the mechanism of that bug). `shapeNodes` recomputes on
    // every `shapes` data change — a remote edit, a style change, a
    // create/delete elsewhere on the board — and resyncing wholesale from
    // that prop would blow away whatever is actually selected right now.
    // The previous version of this effect tried to have it both ways with
    // `n.selected || !prevSelected.get(n.id) ? n : {...n, selected: true}`
    // — an OR that only ever ADDS selection back in. Since ReactFlowWhite-
    // board's `shapeNodes` memo no longer computes `selected` at all
    // (selection is applied imperatively, once, through the store API —
    // see that memo's comment and the one-shot effect below it), there is
    // now exactly one source of truth for this flag: whatever this
    // effect's own PREVIOUS state said. Every user-driven selection
    // change (click, Escape, pane click, keyboard select) goes through
    // `handleShapeNodesChange` directly and updates `shapeNodesState`
    // before this effect ever runs again, so carrying `prev.selected`
    // forward here can only ever preserve the live truth — it cannot
    // resurrect a cleared selection, and it cannot re-assert a stale one,
    // because there is no second opinion left to disagree with it.
    setShapeNodesState((prev) => {
      const prevSelected = new Map(prev.map((n) => [n.id, n.selected]))
      return shapeNodes.map((n) => ({
        ...n,
        selected: prevSelected.get(n.id) ?? false,
      }))
    })
  }, [shapeNodes, setShapeNodesState])
  const shapeIdSet = useMemo(
    () => new Set(shapeNodesState.map((s) => s.id)),
    [shapeNodesState],
  )

  // Connector edges (Phase 1) — same separate-state pattern as relationship
  // edges, merged into the single <ReactFlow edges> array below.
  const [
    connectorEdgesState,
    setConnectorEdgesState,
    handleConnectorEdgesChange,
  ] = useEdgesState<ConnectorEdgeType>(connectorEdges)
  useEffect(() => {
    setConnectorEdgesState(connectorEdges)
  }, [connectorEdges, setConnectorEdgesState])
  const connectorIdSet = useMemo(
    () => new Set(connectorEdgesState.map((c) => c.id)),
    [connectorEdgesState],
  )

  // Table nodes are never natively deletable (GH #106 Bug 1 fix) — Delete/
  // Backspace must always route through the table confirmation dialog
  // (useTableDeletion), never React Flow's own removal. Area nodes carry
  // their own `deletable` (== canEdit) from the areaNodes prop. Comment pins
  // are always non-deletable (deletion goes through the popover's own
  // delete action) — see the node-level flags set in ReactFlowWhiteboard.
  const mergedNodes = useMemo(
    () => [
      ...areaNodesState,
      // KEEP THIS ORDER (L2): shapes go BEFORE the table `deletable: false`
      // map, never flattened into a bare spread with tables — the map below
      // force-marks table nodes deletable: false (GH #106 Bug 1) so
      // Delete/Backspace always routes through useTableDeletion's
      // confirmation dialog. Shape nodes carry their own `deletable: canEdit`
      // from the shapeNodes prop, so they are not touched by that map.
      ...shapeNodesState,
      ...nodes.map((n) =>
        n.deletable === false ? n : { ...n, deletable: false },
      ),
      // Reference nodes (LizMeter #83) sit with the tables. Like tables they
      // are never natively deletable — Delete/Backspace routes through the
      // confirmation dialog, not React Flow's own removal.
      ...externalTableNodesState.map((n) =>
        n.deletable === false ? n : { ...n, deletable: false },
      ),
      ...commentNodesState,
    ],
    [
      areaNodesState,
      shapeNodesState,
      nodes,
      externalTableNodesState,
      commentNodesState,
    ],
  )

  // Selection and hover state for highlighting
  const [activeTableId, setActiveTableId] = useState<string | null>(null)
  const [hoveredTableId, setHoveredTableId] = useState<string | null>(null)

  // LizMeter #83 tactical fix (2026-09-10) — `initialFocusTableId` latched
  // at mount. `useRef(initialFocusTableId)` only reads the argument on the
  // FIRST render; React ignores it on every render after. That is
  // deliberate: Step 5 of the fix strips `?focusTable=` from the URL once
  // the focus lands, which flips the prop back to `null`/`undefined` on this
  // same mounted instance — without the ref, that would look like "focus
  // target changed" and could re-suppress/re-fire the effect below.
  const initialFocusTableIdRef = useRef(initialFocusTableId)
  // One-shot guard for the initial-focus effect below — fires at most once
  // per mount.
  const initialFocusAppliedRef = useRef(false)

  // Canvas edit overlay (tactical plan Phase 3, "In-place DOM edit
  // overlay") — editingTableId is the one table (if any) whose full-DOM
  // TableNode is mounted in place over the chrome-light canvas render;
  // initialEditingField carries which column/field to open the moment that
  // overlay mounts (double-click-a-column direct-edit), consumed once by
  // the target TableNode instance. Exposed via CanvasEditContext below so
  // TableNode (rendered through nodeTypes, not passed props) can read/act
  // on it — same rationale as CanvasModeContext.
  const [editingTableId, setEditingTableId] = useState<string | null>(null)
  const [initialEditingField, setInitialEditingField] =
    useState<InitialEditingField | null>(null)

  // LizMeter #53 fix: retargeting-immune double-press tracker for
  // `registerEditPress` (see CanvasEditContextValue's doc comment for the
  // full mechanism). Lives on this stable ReactFlowCanvas instance, NOT
  // inside TableNode — a TableNode remount (plausibly part of the churn this
  // bug depends on) must not reset a half-completed double-press.
  const pressTrackerRef = useRef<{ key: string; time: number } | null>(null)

  // requestEdit replaces whatever table was previously overlaid (at most
  // one overlay at a time — locked decision #3) — a double-click on table B
  // while table A is overlaid just calls this again with B, which is the
  // entire "switch" behavior (locked decision #2); TableNode's own
  // commit-on-exit effect (mirroring the LOD blur-commit pattern) notices
  // editingTableId moved away from A and resolves any open edit there
  // before it collapses back to chrome-light.
  const requestEdit = useCallback(
    (
      tableId: string,
      columnId?: string,
      field?: 'name' | 'dataType' | 'tableName',
    ) => {
      setEditingTableId(tableId)
      setInitialEditingField(
        columnId && field
          ? { tableId, columnId, field }
          : field === 'tableName'
            ? { tableId, field }
            : { tableId },
      )
    },
    [],
  )

  const exitEdit = useCallback(() => {
    setEditingTableId(null)
    setInitialEditingField(null)
  }, [])

  // LizMeter #53 fix — see CanvasEditContextValue's `registerEditPress` doc
  // comment for the full mechanism (mousedown-based double-press detector,
  // immune to the click/dblclick retargeting a mid-click re-render can
  // cause). Two mousedowns on the same tableId/columnId key within
  // DOUBLE_PRESS_WINDOW_MS call requestEdit directly; anything else just
  // records the press and waits.
  const registerEditPress = useCallback(
    (
      tableId: string,
      columnId?: string,
      field?: 'name' | 'dataType' | 'tableName',
    ) => {
      const key = columnId
        ? `${tableId}:${columnId}`
        : field === 'tableName'
          ? `${tableId}:header`
          : tableId
      // Monotonic clock: a wall-clock step must not lapse the press window.
      const now = performance.now()
      const prev = pressTrackerRef.current
      if (
        prev &&
        prev.key === key &&
        now - prev.time <= DOUBLE_PRESS_WINDOW_MS
      ) {
        pressTrackerRef.current = null
        requestEdit(tableId, columnId, field)
      } else {
        pressTrackerRef.current = { key, time: now }
      }
    },
    [requestEdit],
  )

  // Drag guard (LizMeter #53 premortem finding): clear any in-flight
  // double-press tracking wherever a real node drag or column-reorder drag
  // actually starts, so a mousedown that begins a drag can never later
  // combine with an unrelated double-click elsewhere within the window.
  const cancelEditPress = useCallback(() => {
    pressTrackerRef.current = null
  }, [])

  // Header-icon affordance click (note / comment / relations) → open the
  // in-place popover/panel without the edit overlay. A fresh object each call
  // so clicking the same icon twice re-fires. The target TableNode calls
  // `consumeAffordance` once it has handled the request, which clears it — a
  // table that unmounts and remounts (viewport culling) must not replay it.
  const [affordanceRequest, setAffordanceRequest] =
    useState<AffordanceRequest | null>(null)
  const requestAffordance = useCallback(
    (tableId: string, kind: AffordanceRequest['kind'], columnId?: string) => {
      setAffordanceRequest({ tableId, kind, columnId })
    },
    [],
  )
  const consumeAffordance = useCallback((request: AffordanceRequest) => {
    setAffordanceRequest((current) => (current === request ? null : current))
  }, [])

  // Escape closes the overlay (locked decision #2) — listener only active
  // while an overlay is actually open, so it never intercepts Escape
  // elsewhere on the board (e.g. closing an unrelated popover).
  //
  // Guarded on `!e.defaultPrevented` (code review defect 1, BLOCKER): Radix's
  // DismissableLayer (backing DataTypeSelector, DeleteColumnDialog, note/
  // comment popovers) registers a capture-phase Escape handler that calls
  // `preventDefault()` — but NOT `stopPropagation()` — when it dismisses a
  // nested layer. Without this guard, dismissing a nested dropdown/dialog/
  // popover with Escape ALSO bubbles to this document listener (bubble
  // phase runs after capture) and tears down the whole edit overlay in the
  // same keystroke. The guard lets a single Escape close only the topmost
  // nested layer; a second, unconsumed Escape then closes the overlay
  // itself. Any other Escape-cancel handler in the overlaid subtree (e.g.
  // InlineNameEditor, AreaNode's rename input) must likewise call
  // `preventDefault()` on its own cancel to avoid double-closing.
  useEffect(() => {
    if (!editingTableId) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        exitEdit()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [editingTableId, exitEdit])

  // Clear the overlay if its target table no longer exists (code review
  // defect 2, WARNING). Table deletion never routes through requestEdit/
  // exitEdit — local delete (ReactFlowWhiteboard.tsx) and remote delete
  // (onTableDeleted) both just filter the node out of `initialNodes`, and
  // table nodes are `deletable: false` so onNodesDelete (below) never sees
  // them either. Without this, deleting the overlaid table (reachable via
  // its full-DOM context menu while the overlay is open) leaves
  // `editingTableId` pointing at a dead id: the Escape listener above stays
  // mounted and CanvasNodeLayer's draw-skip filter permanently excludes a
  // nonexistent id until an unrelated pane-click/Escape/double-click
  // happens to null it. Keyed on `nodes` (not `initialNodes`) so it reacts
  // to the same synced node list the rest of the canvas renders from,
  // covering both the local and remote delete paths.
  useEffect(() => {
    if (!editingTableId) return
    if (nodes.some((n) => n.id === editingTableId)) return
    exitEdit()
  }, [editingTableId, nodes, exitEdit])

  const canvasEditContextValue = useMemo(
    () => ({
      editingTableId,
      initialEditingField,
      affordanceRequest,
      requestEdit,
      requestAffordance,
      consumeAffordance,
      exitEdit,
      registerEditPress,
      cancelEditPress,
    }),
    [
      editingTableId,
      initialEditingField,
      affordanceRequest,
      requestEdit,
      requestAffordance,
      consumeAffordance,
      exitEdit,
      registerEditPress,
      cancelEditPress,
    ],
  )

  // Root wrapper DOM ref (GH #121 perf) — lets the hover-highlight effect
  // below toggle CSS classes directly on React Flow's own `.react-flow__node`
  // wrapper elements, bypassing setNodes/React re-render entirely on hover.
  const wrapperRef = useRef<HTMLDivElement>(null)

  /**
   * Space-to-pan (see `useSpaceHeld`). While it is held, a drag must move the
   * CAMERA and nothing else — not a node, not an area, not a marquee, not a
   * shape being drawn.
   *
   * React Flow's own `panActivationKeyCode` (default `'Space'`) covers only
   * half of that: it forces `panOnDrag` on for the pane, but node dragging
   * never consults it, so pressing space over a table still dragged the
   * table. The three lines that close the gap are:
   *
   *  - `is-space-panning` on the wrapper, which drops `pointer-events` on
   *    nodes and edges (react-flow-theme.css). The press then hit-tests to
   *    `.react-flow__pane` instead, so React Flow's node drag never starts
   *    and d3-zoom pans exactly as it would over empty canvas. This is done
   *    in CSS rather than by flipping `nodesDraggable`, because that prop
   *    feeds every node's memo and would re-render the whole board twice per
   *    space press.
   *  - `suspended` on ShapeDrawOverlay, which claims pointerdown in the
   *    capture phase and would otherwise draw a shape instead of panning.
   *
   * One case is deliberately NOT covered: Shift held together with space
   * still draws a selection box. See the `panOnDrag` prop below for why the
   * only available lever is worse than the gap.
   */
  const spacePanning = useSpaceHeld(wrapperRef)

  // GH #138 — pending `jump-pulse` timer, covering both phases: the initial
  // delay before the deferred DOM lookup/class-add (waiting for `fitView` to
  // settle and the target to mount) and, once added, the later removal. A
  // rapid re-jump (same or different table, before the previous pulse
  // finished either phase) clears the prior timeout instead of letting it
  // fire late/early against whichever node or phase is stale by then.
  const jumpPulseTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // React Flow instance — used by the search-palette focus request below to
  // pan/zoom the viewport (shares the store with the container's instance).
  const { fitView, setCenter, getZoom, screenToFlowPosition, getInternalNode } =
    useReactFlow()
  const reactFlowStore = useStoreApi()

  // Edge side routing needs each table's RENDERED width. Node objects from
  // props never carry it, and `nodes` state loses it whenever it is replaced
  // from props; React Flow's internal store always has the last measurement.
  const withMeasured = useCallback(
    <T extends TableNodeType>(n: T): T => {
      if (n.measured?.width) return n
      const measured = getInternalNode(n.id)?.measured
      return measured?.width ? { ...n, measured } : n
    },
    [getInternalNode],
  )

  // Handle geometry for the orthogonal edge router. A column's row y comes from
  // the store's measured `handleBounds` as an offset from the node's top-left,
  // so the pass adds it to the (possibly mid-drag) absolute positions it
  // already holds; the line itself starts on the table border. Reference nodes that the drag callbacks do not carry are
  // read from the store as extra obstacles.
  const routeGeometry = useMemo<RouteGeometry>(
    () => ({
      getPortOffsets: (nodeId, columnId, type) => {
        const bounds = getInternalNode(nodeId)?.internals.handleBounds?.[type]
        const left = bounds?.find(
          (h) => h.id === createColumnHandleId(nodeId, columnId, 'left', type),
        )
        const right = bounds?.find(
          (h) => h.id === createColumnHandleId(nodeId, columnId, 'right', type),
        )
        if (!left || !right) return null
        // The line starts on the table border, so only the row's y is read.
        return { y: left.y + left.height / 2 }
      },
      getSize: (nodeId) => {
        const m = getInternalNode(nodeId)?.measured
        return m?.width && m.height
          ? { width: m.width, height: m.height }
          : null
      },
      getExtraObstacles: (excludeIds) => {
        const out: Array<Rect> = []
        for (const n of reactFlowStore.getState().nodeLookup.values()) {
          if (excludeIds.has(n.id)) continue
          const r = nodeObstacleRect(n)
          if (r) out.push(r)
        }
        return out
      },
    }),
    [getInternalNode, reactFlowStore],
  )

  // GH #138 / LizMeter #83 — the shared "landing cue": persistent
  // active-highlight plus a one-shot `jump-pulse` DOM class toggle. Extracted
  // so the search palette's ad hoc `focusRequestToken` path and the
  // initial-mount `initialFocusTableId` path apply IDENTICAL arrival
  // feedback instead of two copies that could drift. Callers pass the id
  // that just landed.
  //
  // The `jump-pulse` querySelector is deferred (not run synchronously) —
  // see the original comment this was extracted from, still on the search
  // effect below — because `onlyRenderVisibleElements` can cull the target
  // from the DOM until the viewport pan/zoom settles.
  const applyLandingCue = useCallback((tableId: string) => {
    setActiveTableId(tableId)
    if (jumpPulseTimeoutRef.current !== null) {
      clearTimeout(jumpPulseTimeoutRef.current)
      jumpPulseTimeoutRef.current = null
    }
    jumpPulseTimeoutRef.current = setTimeout(() => {
      const targetEl = wrapperRef.current?.querySelector(
        `.react-flow__node[data-id="${tableId}"]`,
      )
      if (targetEl) {
        targetEl.classList.remove('jump-pulse')
        // Force reflow so re-adding the class restarts the CSS animation
        // even when it's already present (rapid re-jump to the same table).
        void (targetEl as HTMLElement).offsetWidth
        targetEl.classList.add('jump-pulse')
        jumpPulseTimeoutRef.current = setTimeout(() => {
          targetEl.classList.remove('jump-pulse')
          jumpPulseTimeoutRef.current = null
        }, 1000)
      } else {
        jumpPulseTimeoutRef.current = null
      }
    }, 320)
  }, [])

  // Single-click on the minimap recenters the viewport on that point.
  // `position` is already in flow coordinates; drag-to-pan is handled
  // natively by the `pannable` prop below.
  const onMinimapClick = useCallback(
    (_event: ReactMouseEvent, position: { x: number; y: number }) => {
      setCenter(position.x, position.y, { zoom: getZoom(), duration: 200 })
    },
    [setCenter, getZoom],
  )

  // Track drag in progress — ReactFlow fires mouseLeave/mouseEnter when drag
  // starts/stops, which would trigger unnecessary highlighting recalculations.
  const isDraggingRef = useRef(false)

  // Track whether React Flow has measured all nodes; used for one-shot
  // post-measure edge re-routing inside the overlay (Enhancement 2).
  const nodesInitialized = useNodesInitialized()
  const lastRoutedSizeKeyRef = useRef<number | null>(null)

  // Keep a ref to the latest edges so the highlighting effect can read current
  // edges without adding them to its dependency array (which would cause an
  // infinite loop via setEdges).
  const edgesRef = useRef(edges)
  useEffect(() => {
    edgesRef.current = edges
  })

  // Keep refs to the latest selection/relations-preview state so the
  // initialNodes-sync effect below can read current values without adding
  // them to its dependency array (see that effect's comment for why: adding
  // them would re-fire the sync on every click/toggle and rebuild the node
  // store from the possibly-stale `initialNodes` prop).
  const activeTableIdRef = useRef(activeTableId)
  useEffect(() => {
    activeTableIdRef.current = activeTableId
  })
  const relationsPreviewTableIdRef = useRef(relationsPreviewTableId)
  useEffect(() => {
    relationsPreviewTableIdRef.current = relationsPreviewTableId
  })

  // Memoize node and edge types for performance
  const memoizedNodeTypes = useMemo(() => nodeTypes, [])
  const memoizedEdgeTypes = useMemo(() => edgeTypes, [])

  // Update nodes when initialNodes changes. Re-apply highlighting on every
  // sync so an unrelated parent re-push (refetch, peer/position update,
  // isConnected toggle, callback re-injection) does NOT clobber
  // isRelationsPreviewOpen / isActiveHighlighted back to false — the parent's
  // source nodes never carry those flags (GH #134; regression exposed by the
  // #121 hover-highlight split that removed the hover-driven re-apply).
  //
  // Deliberately keyed on [initialNodes, setNodes] ONLY — activeTableId and
  // relationsPreviewTableId are read via ref, NOT as deps. Single-table drag
  // (ReactFlowWhiteboard.tsx) is non-optimistic: it only patches local state
  // once the mutation's onSuccess round-trips, and `initialNodes` is not kept
  // in sync via onNodesChange in the meantime. If this effect depended on
  // activeTableId/relationsPreviewTableId, clicking a different table mid-drag
  // (before the save lands) would re-fire it and rebuild every node from that
  // stale `initialNodes` prop — snapping the just-dragged table back to its
  // pre-drag position (GH #134 review BLOCKER). Reading selection/preview via
  // ref makes this effect fire ONLY on a genuine initialNodes re-push, leaving
  // the L464-475 effect below as the sole owner of click/toggle
  // re-highlighting.
  //
  // This is also the ONE inbound coordinate boundary for area nesting: the
  // parent hands us ABSOLUTE positions, and a member table is stored here as a
  // React Flow child, whose position must be RELATIVE to its area (see
  // node-nesting.ts). `parentIndex` is a dep because a table joining or leaving
  // an area, or its area committing a move, genuinely does change the anchor —
  // and it is derived from the `areaNodes` prop, so it does NOT tick during a
  // drag and cannot re-fire this effect mid-gesture (the GH #134 hazard above).
  useEffect(() => {
    const parents = parentIndex
    const highlighted = calculateHighlighting(
      initialNodes,
      edgesRef.current,
      activeTableIdRef.current,
      null,
      relationsPreviewTableIdRef.current,
    ).nodes
    // Carry each node's measured size over: a rebuilt node without it stays
    // hidden (and ignores the pointer) until React Flow measures it again, so
    // a click that lands in that gap, such as the one that blur-commits a
    // column name and presses a header button, would hit the pane.
    setNodes((prev) => {
      const measured = new Map(prev.map((n) => [n.id, n.measured]))
      return (
        parents.size === 0
          ? highlighted
          : highlighted.map((n) => {
              const parent = parents.get(n.id)
              if (!parent) return n
              return {
                ...n,
                parentId: parent.id,
                position: toRelative(n.position, parent),
              }
            })
      ).map((n) => {
        const size = measured.get(n.id)
        return size && !n.measured ? { ...n, measured: size } : n
      })
    })
    // Keyed on the WHOLE `parentIndex`, positions included — not on membership
    // alone. A child's stored position is relative to its parent's ORIGIN, so
    // when an area moves its children must be re-anchored against the new
    // origin or they travel with it. That is fine for a deliberate area drag
    // (they should travel) but wrong for an auto-fit: `refitArea` repositions
    // the area around its members, and without this dep every member that the
    // user did NOT touch slid by the refit delta — dragging one table visibly
    // dragged its neighbours. `areas` state does not change during a drag (React
    // Flow owns the live drag position and only commits on drag stop), so this
    // dep ticks on committed changes only, never per frame.
  }, [initialNodes, parentIndex, setNodes])

  // Search palette focus request — when the container bumps focusRequestToken,
  // pan/zoom to the requested table and mark it active-highlighted. Keyed on
  // the token (not the id) so re-selecting the same table re-fires; token 0 is
  // the initial value and never triggers a jump on mount.
  useEffect(() => {
    const decision = computeSearchFocusDecision({
      focusRequestToken,
      focusRequestTableId,
    })
    if (decision.kind === 'skip') return
    void fitView({
      nodes: [{ id: decision.targetId }],
      duration: decision.duration,
      maxZoom: decision.maxZoom,
    })
    // GH #138 — landing cue (persistent active-highlight + one-shot
    // `jump-pulse`), shared with the initial-mount focus path below via
    // `applyLandingCue` so the two cannot drift (LizMeter #83 tactical fix).
    applyLandingCue(decision.targetId)
    // Intentionally keyed on focusRequestToken only — fire on token bump only.
    // `fitView`/`applyLandingCue` (both stable) and `focusRequestTableId` are
    // read fresh each time the token bumps; including focusRequestTableId
    // would also refire this effect whenever the id changes without a token
    // bump, defeating the "bump-to-refire" contract (re-selecting the same
    // table must still jump to it).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequestToken])

  // LizMeter #83 tactical fix (2026-09-10) — the initial-mount focus fit.
  // Gated on `nodesInitialized` (the SAME guard the edge re-routing effect
  // above uses) rather than on the node merely being present in `nodes`,
  // because the built-in mount `fitView` this replaces (see the `fitView`
  // prop below) only ever ran against MEASURED nodes too — an unmeasured
  // `fitView` is a no-op, which was the entire bug (see tactical plan Root
  // Cause). `duration: 0` because this IS the first paint, not an
  // animation (Locked Decision 1) — the built-in whole-board fit is
  // suppressed below specifically so this can be the only fit that runs.
  // `maxZoom: 1.2` matches the search palette exactly (Locked Decision,
  // "Zoom parity").
  //
  // Fires at MOST once per mount (`initialFocusAppliedRef`), success or
  // fallback. Fallback (Step 4): if the target id is not among the measured
  // nodes (deleted table, hand-edited URL, wrong board), a plain `fitView()`
  // runs instead — without this, suppressing the built-in fit below would
  // leave a stale link sitting at React Flow's raw default viewport with NO
  // fit at all, a regression the pre-fix code never had.
  useEffect(() => {
    const decision = computeInitialFocusDecision({
      targetId: initialFocusTableIdRef.current,
      nodesInitialized,
      alreadyApplied: initialFocusAppliedRef.current,
      nodeIds: nodes.map((node) => node.id),
    })
    if (decision.kind === 'skip') return
    initialFocusAppliedRef.current = true

    if (decision.kind === 'focus') {
      void fitView({
        nodes: [{ id: decision.targetId }],
        duration: 0,
        maxZoom: 1.2,
      })
      applyLandingCue(decision.targetId)
    } else {
      void fitView()
    }
    onInitialFocusApplied?.()
  }, [nodesInitialized, nodes, fitView, applyLandingCue, onInitialFocusApplied])

  // Clear any pending jump-pulse removal timer on unmount.
  useEffect(() => {
    return () => {
      if (jumpPulseTimeoutRef.current !== null) {
        clearTimeout(jumpPulseTimeoutRef.current)
      }
    }
  }, [])

  // Keyboard traversal focus ring (FR-019a) — direct DOM class toggle on the
  // target shape's own `.react-flow__node-shape` wrapper, mirroring the
  // hover-highlight/jump-pulse pattern above (bypasses setNodes/React
  // re-render entirely, see the prop comment for why that matters here).
  // Deferred one animation frame: `onlyRenderVisibleElements` can cull an
  // off-screen shape from the DOM until the traversal effect's own
  // `setCenter` pan has had a chance to mount it.
  const kbdFocusedElRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (kbdFocusedElRef.current) {
      kbdFocusedElRef.current.classList.remove('kbd-focused')
      kbdFocusedElRef.current = null
    }
    if (!keyboardFocusedShapeId) return
    const raf = requestAnimationFrame(() => {
      const el = wrapperRef.current?.querySelector<HTMLElement>(
        `.react-flow__node[data-id="${keyboardFocusedShapeId}"] .react-flow__node-shape`,
      )
      if (el) {
        el.classList.add('kbd-focused')
        kbdFocusedElRef.current = el
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [keyboardFocusedShapeId])

  // Update edges when initialEdges changes — immediately recalculate handles
  // based on the current node positions so edges start pointing the right way.
  useEffect(() => {
    if (initialEdges.length === 0) {
      setEdges(initialEdges)
      return
    }

    // Edges referencing a deleted or stale column are silently excluded to
    // prevent the "[React Flow]: Couldn't create edge for source handle id"
    // warning flood that occurs when handle IDs no longer match any
    // registered handle. Shared with TableFocusOverlay.tsx.
    const validEdges = filterValidEdges(
      initialNodes,
      initialEdges,
      externalColumnIds,
    )

    // Reference nodes route like tables — pass them in, or an edge to one
    // keeps the default right→left handles no matter where the node sits.
    //
    // The props carry no rendered size, so the side choice would fall back to
    // DEFAULT_NODE_WIDTH. A wide table then "ends" far left of where it
    // really does, and an edge to a table that sits just right of it leaves
    // from the wrong side and runs behind the table, hiding its label. This
    // effect re-runs on every edge or node prop change (drag stop, label edit,
    // reconnect, refetch) long after the one-shot post-measure pass, so take
    // the measured size from React Flow's store whenever it has one.
    const routableNodes = [
      ...initialNodes,
      ...(externalTableNodes as unknown as Array<TableNodeType>),
    ].map(withMeasured)
    const allNodeIds = new Set(routableNodes.map((n) => n.id))
    // Handle sides and bundle offsets both derive from the node positions, so
    // page load, peer re-sync and Auto Layout all land on the same fan-out.
    setEdges((prevEdges) =>
      recalculateEdgeRouting(
        carryRoutes(validEdges, prevEdges),
        routableNodes,
        allNodeIds,
        routeGeometry,
      ),
    )
  }, [
    initialEdges,
    initialNodes,
    externalTableNodes,
    externalColumnIds,
    setEdges,
    withMeasured,
    routeGeometry,
  ])

  // Forget the last routed widths whenever the node set changes (drag stop,
  // peer update, overlay re-opened with a different focal table): the props
  // pass above may have routed with default widths, so the next measurement
  // must re-route even when the widths come back the same.
  useEffect(() => {
    lastRoutedSizeKeyRef.current = null
  }, [initialNodes])

  // Re-route after React Flow measures nodes, and again whenever a measured
  // width changes. Side choice needs each table's RENDERED width; without it
  // routing falls back to DEFAULT_NODE_WIDTH and a wide table "ends" far left
  // of its real right edge.
  //
  // Not a one-shot: every time the props sync replaces `nodes` (drag stop,
  // peer update, refetch), the new node objects carry no `measured`, and React
  // Flow re-measures them a frame later. A one-shot fired in that window —
  // `nodesInitialized` still true from the last render — and routed with
  // default widths, then never ran again: an edge between a wide table and one
  // just right of it left from the wrong side, ran behind the table and hid
  // its label. So: skip while any width is missing, and route once per
  // distinct set of sizes (drags move positions, not sizes, so this does not
  // run per drag frame). Heights count too: the obstacle router routes around
  // each table's full box, and a height change (zoom crossing the
  // level-of-detail threshold, a column added) moves the handles and the box.
  //
  // `nodes` is React Flow state, where an area member's position is RELATIVE
  // to its area. Edge routing compares positions across tables, so it must get
  // ABSOLUTE ones: fed the relative x, a member of an area far left of the
  // origin looked like it sat right of its partner, and its edge left from the
  // wrong side and looped around both tables. Reference nodes are never nested.
  const measuredSizeKey = useStore(selectTableSizeKey)
  const routeAfterMeasureRef = useRef({ nodes, externalTableNodesState })
  routeAfterMeasureRef.current = { nodes, externalTableNodesState }

  useEffect(() => {
    if (!nodesInitialized || measuredSizeKey === null) return
    if (lastRoutedSizeKeyRef.current === measuredSizeKey) return
    lastRoutedSizeKeyRef.current = measuredSizeKey
    const { nodes: liveNodes, externalTableNodesState: liveExternal } =
      routeAfterMeasureRef.current
    setEdges((prevEdges) => {
      if (prevEdges.length === 0) return prevEdges
      const measured = [
        ...toAbsoluteNodes(liveNodes, parentIndex),
        ...(liveExternal as unknown as typeof liveNodes),
      ]
      const allIds = new Set(measured.map((n) => n.id))
      return recalculateEdgeRouting(prevEdges, measured, allIds, routeGeometry)
    })
  }, [nodesInitialized, measuredSizeKey, parentIndex, setEdges, routeGeometry])

  // Apply NODE highlighting when selection/relations-preview changes (GH
  // #121 perf, opt #1). Deliberately keyed on [activeTableId,
  // relationsPreviewTableId] only — NOT hoveredTableId — since these are
  // rare, user-initiated events (a click, opening the relations panel), so
  // rebuilding + re-setting the full node array here is cheap relative to
  // how often it fires. hoveredTableId is handled by two SEPARATE,
  // cheaper mechanisms below: a setEdges-only effect (edges are far fewer
  // than nodes) and a DOM-class effect that never touches React state at
  // all — hovering a table on a large board no longer re-renders every
  // other table node.
  //
  // Uses the functional updater form of setNodes so we always operate on the
  // current node list rather than a stale closure snapshot. edgesRef.current
  // provides the latest edges without adding edges to the dependency array
  // (which would cause an infinite loop via setEdges).
  useEffect(() => {
    setNodes((currentNodes) => {
      const highlighted = calculateHighlighting(
        currentNodes,
        edgesRef.current,
        activeTableId,
        null,
        relationsPreviewTableId,
      )
      return highlighted.nodes
    })
  }, [activeTableId, relationsPreviewTableId, setNodes])

  // Apply EDGE highlighting on hover OR active-selection changes (GH #121
  // perf). Edges stay on the setEdges path unconditionally (edges are far
  // fewer than the DOM cost of a full table node, so this doesn't have the
  // same re-render blast radius the node array did) — only the NODE array
  // rebuild moved off the hot hover path above.
  useEffect(() => {
    setEdges((currentEdges) =>
      calculateEdgeHighlighting(currentEdges, activeTableId, hoveredTableId),
    )
  }, [activeTableId, hoveredTableId, setEdges])

  // Hover highlight — DOM-only, no setNodes (GH #121 perf, opt #1's primary
  // win). Hovering a table on a 100-200 table board used to call
  // setNodes(currentNodes => …) on EVERY hover, rebuilding + re-setting the
  // entire node array (an O(N) allocation plus a new `nodes` identity handed
  // to React Flow) just to restyle the hovered table + its 1-hop neighbors.
  // Toggling a CSS class directly on React Flow's own per-node wrapper
  // elements achieves the identical visual (see the `.rf-hover-highlighted`
  // rules in react-flow-theme.css) without any React re-render at all.
  //
  // Skips the node currently holding the relations-preview top z-index tier
  // (NODE_RELATIONS_PREVIEW, set by the node-array effect above) so a hover
  // never downgrades it — `.rf-hover-highlighted`'s `!important` z-index
  // would otherwise clobber that higher tier. relationsPreviewTableId IS in
  // the dependency array (unlike a ref-read) so that toggling the relations
  // panel open/closed on the table currently being hovered (the panel's
  // trigger button lives inside the hovered table's own header — clicking it
  // does not fire mouseleave/mouseenter) re-evaluates this effect and either
  // removes the stale class from that table or re-adds it, instead of
  // leaving a `!important` z-index:1000 in place that would silently
  // override the just-assigned z-index:2000 relations-preview tier.
  useEffect(() => {
    const container = wrapperRef.current
    if (!container || !hoveredTableId) return

    const { relatedTableIds } = getDirectlyRelatedTableIds(
      hoveredTableId,
      edgesRef.current,
    )
    const touched: Array<Element> = []
    relatedTableIds.forEach((id) => {
      if (id === relationsPreviewTableId) return
      const el = container.querySelector(`.react-flow__node[data-id="${id}"]`)
      if (el) {
        el.classList.add('rf-hover-highlighted')
        touched.push(el)
      }
    })

    return () => {
      touched.forEach((el) => el.classList.remove('rf-hover-highlighted'))
    }
  }, [hoveredTableId, relationsPreviewTableId])

  // Handle node click (selection + optional external callback). Comment pins
  // (GH #110) manage their own Popover open state internally and stop
  // propagation on their trigger, so this should rarely fire for them — the
  // commentIdSet guard is defense-in-depth against treating a comment's id
  // as a table selection (which would spuriously clear real highlighting).
  const onNodeClick = useCallback<NodeMouseHandler>(
    (event, node) => {
      if (commentIdSet.has(node.id)) return
      setActiveTableId(node.id)
      onNodeClickProp?.(node.id, event)
    },
    [commentIdSet, onNodeClickProp],
  )

  // Handle pane click (clear selection). Forwards the native event so
  // callers can derive a flow position (comment placement tool, GH #110).
  const onPaneClick = useCallback(
    (event: ReactMouseEvent) => {
      setActiveTableId(null)
      // Empty-pane click closes the edit overlay (locked decision #2).
      exitEdit()
      onPaneClickProp?.(event)
    },
    [onPaneClickProp, exitEdit],
  )

  // Handle node mouse enter (hover) — skip during drag (ReactFlow fires this on drag end)
  const onNodeMouseEnter = useCallback<NodeMouseHandler>((_event, node) => {
    if (isDraggingRef.current) return
    perfTracker.setGesture('hover') // no-op unless recording
    setHoveredTableId(node.id)
  }, [])

  // Handle node mouse leave (unhover) — skip during drag (ReactFlow fires this on drag start)
  const onNodeMouseLeave = useCallback<NodeMouseHandler>((_event, _node) => {
    if (isDraggingRef.current) return
    perfTracker.clearGesture('hover') // no-op unless recording
    setHoveredTableId(null)
  }, [])

  // Helper: merge dragged node positions into the current nodes array so the
  // recalculation always uses the latest coordinates even if React state is
  // one frame behind.
  const mergeCurrentPositions = useCallback(
    (
      node: TableNodeType,
      draggedNodes: Array<TableNodeType>,
    ): Array<TableNodeType> => {
      // Build a quick lookup of updated positions from the drag event
      const updatedPositions = new Map<string, { x: number; y: number }>()
      updatedPositions.set(node.id, node.position)
      draggedNodes.forEach((n) => updatedPositions.set(n.id, n.position))

      // Back to ABSOLUTE before this reaches edge routing: a member table's
      // position — both in `nodes` state and in the drag event — is relative to
      // its area, and handle geometry is computed in absolute flow space.
      return [
        ...toAbsoluteNodes(
          nodes.map((n) => {
            const updated = updatedPositions.get(n.id)
            return withMeasured(updated ? { ...n, position: updated } : n)
          }),
          parentIndex,
        ),
        // Edges to a reference node need it in the list, or they fall back
        // to the smooth-step path for the whole drag.
        ...(externalTableNodesState as unknown as Array<TableNodeType>),
      ]
    },
    [nodes, parentIndex, withMeasured, externalTableNodesState],
  )

  // rAF-throttle drag-frame edge recalculation (GH #121 perf, opt #5).
  // onNodeDrag can fire more than once per animation frame (e.g. a high
  // poll-rate pointer device), and each firing previously ran a full
  // recalculateEdgeRouting + setEdges pass synchronously. Coalescing
  // to at most one pass per frame — NOT a delay-debounce, which would
  // visibly lag the dragged node's edges — cuts redundant work during drag
  // while keeping edges visually attached every frame. Only the continuous
  // onNodeDrag path is throttled; onNodeDragStop's final recalculation stays
  // synchronous so the drop settles immediately and correctly.
  const dragEdgeRecalcRafRef = useRef<number | null>(null)
  const pendingDragEdgeRecalcRef = useRef<{
    currentNodes: Array<TableNodeType>
    draggedIds: Set<string>
  } | null>(null)

  const cancelPendingDragEdgeRecalc = useCallback(() => {
    if (dragEdgeRecalcRafRef.current !== null) {
      cancelAnimationFrame(dragEdgeRecalcRafRef.current)
      dragEdgeRecalcRafRef.current = null
    }
    pendingDragEdgeRecalcRef.current = null
  }, [])

  const scheduleDragEdgeRecalc = useCallback(
    (currentNodes: Array<TableNodeType>, draggedIds: Set<string>) => {
      pendingDragEdgeRecalcRef.current = { currentNodes, draggedIds }
      if (dragEdgeRecalcRafRef.current !== null) return
      dragEdgeRecalcRafRef.current = requestAnimationFrame(() => {
        dragEdgeRecalcRafRef.current = null
        const pending = pendingDragEdgeRecalcRef.current
        pendingDragEdgeRecalcRef.current = null
        if (!pending) return
        setEdges((prevEdges) =>
          recalculateEdgeRouting(
            prevEdges,
            pending.currentNodes,
            pending.draggedIds,
            routeGeometry,
          ),
        )
      })
    },
    [setEdges, routeGeometry],
  )

  // Cancel any in-flight rAF on unmount so it never calls setEdges after the
  // component is gone.
  useEffect(() => cancelPendingDragEdgeRecalc, [cancelPendingDragEdgeRecalc])

  // Mark drag as started — suppresses hover events that ReactFlow fires on drag
  // begin. Area drags need NO member bookkeeping here any more: members are real
  // React Flow children (todo #55 follow-up), so React Flow moves them with the
  // parent itself. The old start-position snapshot + per-frame delta translation
  // this used to keep is gone with it.
  const onNodeDragStart = useCallback<OnNodeDrag<TableNodeType>>(() => {
    isDraggingRef.current = true
    // LizMeter #53 drag guard — a real node drag starting must never let
    // its own mousedown later combine with an unrelated double-click
    // elsewhere within DOUBLE_PRESS_WINDOW_MS.
    cancelEditPress()
    perfTracker.setGesture('drag') // no-op unless recording
    // Defensive reset — a new drag should never inherit a stale scheduled
    // recalculation from a previous one.
    cancelPendingDragEdgeRecalc()
  }, [cancelEditPress, cancelPendingDragEdgeRecalc])

  // Recalculate edge handles whenever a node is dragged (live feedback).
  // We merge the dragged node's latest position into the nodes array so the
  // calculation is always based on current coordinates.
  const onNodeDrag = useCallback<OnNodeDrag<TableNodeType>>(
    (_event, node, draggedNodes) => {
      // Shapes need no relationship-edge recalculation at all (FR-015):
      // ConnectorEdge subscribes to each endpoint's live position directly
      // via useInternalNode(id), so it re-renders every drag frame with
      // zero extra plumbing here.
      if (shapeIdSet.has(node.id)) return
      if (areaIdSet.has(node.id)) {
        // Members are React Flow children now, so dragging the area already
        // moved them on screen — there is no per-frame translation left to do
        // (and doing one would double-apply the delta). What still has to
        // happen is edge routing: React Flow fires no onNodeDrag for a child
        // that moved because its parent did, so the handles on relationships
        // touching a member would otherwise freeze until the drop.
        //
        // Each member's live ABSOLUTE position is the area's live position
        // (node.position, mid-drag) plus the member's unchanged relative one.
        const liveParent = {
          id: node.id,
          positionX: node.position.x,
          positionY: node.position.y,
        }
        // ONE pass, so a member of the dragged area is converted against its
        // LIVE parent and every other area's members against their static one.
        // (Converting the whole list afterwards would double-apply the offset
        // to exactly the members being dragged.)
        const movedIds = new Set<string>()
        const currentNodes = nodes.map((n) => {
          const parent = parentIndex.get(n.id)
          if (!parent) return n
          if (parent.id !== node.id) {
            return { ...n, position: toAbsolute(n.position, parent) }
          }
          movedIds.add(n.id)
          return { ...n, position: toAbsolute(n.position, liveParent) }
        })
        if (movedIds.size === 0) return
        scheduleDragEdgeRecalc(
          [
            ...currentNodes,
            ...(externalTableNodesState as unknown as Array<TableNodeType>),
          ],
          movedIds,
        )
        return
      }
      const draggedIds = new Set(draggedNodes.map((n) => n.id))
      draggedIds.add(node.id)
      const currentNodes = mergeCurrentPositions(node, draggedNodes)
      scheduleDragEdgeRecalc(currentNodes, draggedIds)
    },
    [
      areaIdSet,
      shapeIdSet,
      mergeCurrentPositions,
      nodes,
      parentIndex,
      scheduleDragEdgeRecalc,
      externalTableNodesState,
    ],
  )

  // Handle node drag stop (position update)
  const onNodeDragStop = useCallback<OnNodeDrag<TableNodeType>>(
    (event, node, draggedNodes) => {
      isDraggingRef.current = false
      perfTracker.clearGesture('drag') // no-op unless recording

      // Area nodes: persist the new position (+ any moved members), skip
      // edge routing / hover.
      if (areaIdSet.has(node.id)) {
        // Members rode along as React Flow children, so their RELATIVE
        // positions are untouched by the drag — each one's new ABSOLUTE
        // position is simply the area's dropped position plus that relative
        // offset. No drag-start snapshot and no delta arithmetic: the thing
        // the old implementation had to reconstruct is now just structure.
        const droppedParent = {
          id: node.id,
          positionX: node.position.x,
          positionY: node.position.y,
        }
        const movedMembers = nodes
          .filter((n) => parentIndex.get(n.id)?.id === node.id)
          .map((n) => {
            const absolute = toAbsolute(n.position, droppedParent)
            return { id: n.id, positionX: absolute.x, positionY: absolute.y }
          })
        onAreaDragStop?.(
          node.id,
          node.position.x,
          node.position.y,
          movedMembers,
        )
        return
      }

      // Cross-file reference nodes (LizMeter #83): persist the new position
      // and stop. A reference IS a DiagramTable row, so the caller writes it
      // through the same table-move path; but it has no `data.table`, so it
      // must not fall through to the edge-routing recalculation below, which
      // reads that field on every dragged node.
      if (externalTableIdSet.has(node.id)) {
        onReferenceDragStop?.(node.id, node.position.x, node.position.y)
        return
      }

      // Shape nodes: persist the new position(s), skip edge routing/hover
      // entirely (tech-spec §10). React Flow reports the WHOLE multi-drag
      // selection to this callback once, so a multi-select drag of N shapes
      // emits exactly N entries here, never per-frame.
      if (shapeIdSet.has(node.id)) {
        const draggedShapeIds = new Set(
          draggedNodes.filter((n) => shapeIdSet.has(n.id)).map((n) => n.id),
        )
        draggedShapeIds.add(node.id)
        const finalPositions = [node, ...draggedNodes]
          .filter((n) => draggedShapeIds.has(n.id))
          // De-duplicate — `node` may also appear in `draggedNodes`.
          .filter((n, i, arr) => arr.findIndex((o) => o.id === n.id) === i)
          .map((n) => ({
            id: n.id,
            positionX: n.position.x,
            positionY: n.position.y,
          }))
        onShapeDragStop?.(finalPositions)
        return
      }

      // Restore hover on the node we just dropped (ReactFlow fires mouseEnter after
      // dragStop which we suppressed, so manually set it here)
      setHoveredTableId(node.id)

      // Final recalculation with latest positions — synchronous (not
      // rAF-throttled) so the drop settles immediately. Cancel any pending
      // scheduled recalc from the last onNodeDrag frame first, so it can't
      // fire a frame later and clobber this authoritative final result with
      // slightly-stale positions.
      cancelPendingDragEdgeRecalc()
      const draggedIds = new Set(draggedNodes.map((n) => n.id))
      draggedIds.add(node.id)
      const currentNodes = mergeCurrentPositions(node, draggedNodes)
      setEdges((prevEdges) =>
        recalculateEdgeRouting(
          prevEdges,
          currentNodes,
          draggedIds,
          routeGeometry,
        ),
      )
      // OUTBOUND coordinate boundary: React Flow reports a nested member's
      // position relative to its area, but everything past this callback —
      // persistence, area membership reconciliation, the query cache — is
      // absolute. Convert before the event leaves the canvas so no consumer
      // has to know nesting exists.
      const parents = parentIndexRef.current
      const toAbsoluteNode = (n: TableNodeType): TableNodeType => {
        const parent = parents.get(n.id)
        return parent ? { ...n, position: toAbsolute(n.position, parent) } : n
      }
      onNodeDragStopProp?.(
        event,
        toAbsoluteNode(node),
        draggedNodes.map(toAbsoluteNode),
      )
    },
    [
      areaIdSet,
      shapeIdSet,
      externalTableIdSet,
      nodes,
      parentIndex,
      cancelPendingDragEdgeRecalc,
      onAreaDragStop,
      onShapeDragStop,
      onReferenceDragStop,
      onNodeDragStopProp,
      mergeCurrentPositions,
      setEdges,
      routeGeometry,
    ],
  )

  // Handle nodes change with custom callback. React Flow fires a single
  // onNodesChange for ALL nodes (tables + areas + comment pins), so we
  // partition by id: area changes go to the area state, comment changes to
  // the comment state, table changes to the existing pipeline.
  const onNodesChange: OnNodesChange<TableNodeType> = useCallback(
    (changes) => {
      const areaChanges: typeof changes = []
      const shapeChanges: typeof changes = []
      const commentChanges: typeof changes = []
      const externalTableChanges: typeof changes = []
      const tableChanges: typeof changes = []
      for (const change of changes) {
        if ('id' in change && areaIdSet.has(change.id)) areaChanges.push(change)
        else if ('id' in change && shapeIdSet.has(change.id))
          shapeChanges.push(change)
        else if ('id' in change && commentIdSet.has(change.id))
          commentChanges.push(change)
        else if ('id' in change && externalTableIdSet.has(change.id))
          externalTableChanges.push(change)
        else tableChanges.push(change)
      }
      if (areaChanges.length > 0) {
        handleAreaNodesChange(areaChanges as any)
      }
      if (shapeChanges.length > 0) {
        handleShapeNodesChange(shapeChanges as any)
      }
      if (commentChanges.length > 0) {
        handleCommentNodesChange(commentChanges as any)
      }
      if (externalTableChanges.length > 0) {
        handleExternalTableNodesChange(externalTableChanges as any)
      }
      handleNodesChange(tableChanges)
      onNodesChangeProp?.(tableChanges)
    },
    [
      areaIdSet,
      shapeIdSet,
      commentIdSet,
      externalTableIdSet,
      handleAreaNodesChange,
      handleShapeNodesChange,
      handleCommentNodesChange,
      handleExternalTableNodesChange,
      handleNodesChange,
      onNodesChangeProp,
    ],
  )

  // Handle edges change with custom callback. Partitions connector changes
  // (selection, removal-from-local-state) into their own state, mirroring
  // the node partitioning above.
  const onEdgesChange: OnEdgesChange<RelationshipEdgeType> = useCallback(
    (changes) => {
      const connectorChanges: typeof changes = []
      const relationshipChanges: typeof changes = []
      for (const change of changes) {
        if ('id' in change && connectorIdSet.has(change.id)) {
          connectorChanges.push(change)
        } else {
          relationshipChanges.push(change)
        }
      }
      if (connectorChanges.length > 0) {
        handleConnectorEdgesChange(connectorChanges as any)
      }
      handleEdgesChange(relationshipChanges)
      onEdgesChangeProp?.(relationshipChanges)
    },
    [
      connectorIdSet,
      handleConnectorEdgesChange,
      handleEdgesChange,
      onEdgesChangeProp,
    ],
  )

  // Edge deletion trigger. Connectors (M1) and relationships both persist
  // from here. The relationship branch closes the Phase 1 gap noted in
  // tech-spec §7: Delete/Backspace used to remove a relationship edge from
  // React Flow's local state and stop there, leaving the row in the database
  // — so the initialEdges resync effect above put the line straight back on
  // the next `initialNodes` change (i.e. as soon as any table was dragged).
  // Routing it to the same mutation as RelationshipEdge's hover delete
  // button gives the key the optimistic parent-state removal, the socket
  // emit, and the rollback-on-error that the button already had.
  const onEdgesDelete = useCallback<OnEdgesDelete>(
    (deletedEdges) => {
      for (const edge of deletedEdges) {
        if (edge.type === 'connector') onConnectorDelete?.(edge.id)
        else onRelationshipDelete?.(edge.id)
      }
    },
    [onConnectorDelete, onRelationshipDelete],
  )

  // Veto a relationship delete when either no delete handler is wired (how
  // TableFocusOverlay mounts us: a read-only preview whose Delete key must
  // be inert, not phantom-remove a line from the dialog) OR the connection
  // that write would need to travel over is not live right now. React Flow
  // applies deletions to its own store BEFORE `onEdgesDelete` runs, so a
  // handler merely being wired never proved the removal could persist — a
  // reconnect blip, backgrounded tab, or sleep/wake between mount and this
  // keypress left the edge vanished locally while the row survived in the
  // database, and the next `initialNodes` change (any table drag)
  // resurrected it via the initialEdges resync effect below. Returning a
  // filtered set keeps other deletions in the batch working.
  //
  // `canDeleteRelationships` reads the WHITEBOARD socket's `connectionState`
  // (threaded down from ReactFlowWhiteboard) — the exact same signal
  // `useRelationshipMutations` gates its own writes on. It is deliberately
  // NOT `isConnected`: that flag belongs to a separate
  // `useColumnCollaboration` socket instance which disagrees with the
  // whiteboard socket for a window after load (reproduced against the real
  // server: the row was deleted while `isConnected` still read false — see
  // the wiring comment in ReactFlowWhiteboard.tsx). Reading the same signal
  // the mutation itself reads means the veto here and the mutation's own
  // refusal can no longer disagree.
  const canPersistRelationshipDelete =
    onRelationshipDelete !== undefined && canDeleteRelationships
  // Typed against the canvas's own generics so it does not widen the node
  // type React Flow infers for the sibling handlers. The connector check
  // reads through `Edge` because RelationshipEdgeType's `type` is narrowed to
  // 'relationship', while the live array is the merged relationship +
  // connector set (same reason the `edges` prop below is cast).
  const onBeforeDelete = useCallback<
    OnBeforeDelete<TableNodeType, RelationshipEdgeType>
  >(
    async ({ nodes: deletedNodes, edges: deletedEdges }) => {
      // Delegates to the exported pure predicate below — kept as the single
      // source of truth for the veto decision so its unit test exercises
      // the exact logic this callback runs (D-12: Playwright has no clean
      // seam to sever the whiteboard Socket.IO connection, so this
      // predicate is the fallback coverage for the disconnected-delete path
      // — see the comment on relationship-deletion.spec.ts's e2e test for
      // that gap).
      const veto = computeRelationshipDeleteVeto({
        deletedEdges: deletedEdges,
        canPersistRelationshipDelete,
        hasRelationshipDeleteHandler: onRelationshipDelete !== undefined,
      })
      if (veto.shouldNotifyRefusal) {
        onRelationshipDeleteRefused?.()
      }
      if (canPersistRelationshipDelete) return true
      return {
        nodes: deletedNodes,
        edges: veto.edges,
      }
    },
    [
      canPersistRelationshipDelete,
      onRelationshipDelete,
      onRelationshipDeleteRefused,
    ],
  )

  // Delete/Backspace on a selected area node (GH #106 Bug 1 fix). Table nodes
  // are marked `deletable: false` above so they never appear here — table
  // deletion always goes through useTableDeletion's confirmation dialog.
  // React Flow's own useKeyPress(deleteKeyCode, { actInsideInputWithModifier:
  // false }) already ignores Delete/Backspace while an input/textarea is
  // focused, so the AreaNode rename field's Backspace keystrokes are safe
  // without an extra guard here.
  const onNodesDelete = useCallback<OnNodesDelete<Node>>(
    (deletedNodes) => {
      for (const deletedNode of deletedNodes) {
        if (areaIdSet.has(deletedNode.id)) {
          onAreaDelete?.(deletedNode.id)
        } else if (shapeIdSet.has(deletedNode.id)) {
          onShapeDelete?.(deletedNode.id)
        }
      }
    },
    [areaIdSet, shapeIdSet, onAreaDelete, onShapeDelete],
  )

  // Track whether a connection drag is in progress to reveal target handles
  const [isConnecting, setIsConnecting] = useState(false)
  // FR-016: whether the IN-PROGRESS drag started from a shape's own handle —
  // narrower than `isConnecting`, and used ONLY to suppress the pre-existing
  // table-column blanket highlight for a shape-originated drag (see the
  // `.is-connecting-from-shape` CSS rule). Never toggled for a table-
  // originated drag, so FR-017's "existing table-to-table flow unaffected"
  // stays exactly as it was — this rule only ever narrows, never widens, the
  // existing highlight.
  const [isConnectingFromShape, setIsConnectingFromShape] = useState(false)

  const onConnectStart = useCallback<OnConnectStart>(
    (_event, params) => {
      setIsConnecting(true)
      setIsConnectingFromShape(!!params.nodeId && shapeIdSet.has(params.nodeId))
    },
    [shapeIdSet],
  )

  const onConnectEnd = useCallback(() => {
    setIsConnecting(false)
    setIsConnectingFromShape(false)
  }, [])

  // Dragging a line's end is a connection drag too: React Flow fires
  // onConnectStart/onConnectEnd for it, so target handles already reveal as
  // drop zones. Dragging the SOURCE end drops on source handles instead, which
  // stay hidden until row hover — this flag reveals them for the drag. React
  // Flow reports the end that stays put, so 'target' means the source end moves.
  const [isReconnectingSource, setIsReconnectingSource] = useState(false)
  const onReconnectStart = useCallback(
    (_event: unknown, _edge: unknown, handleType: 'source' | 'target') =>
      setIsReconnectingSource(handleType === 'target'),
    [],
  )
  const onReconnectEnd = useCallback(() => setIsReconnectingSource(false), [])

  // Stable callback for MiniMap's nodeColor (GH #121 stable-reference audit)
  // — an inline arrow function literal here is a new identity every render.
  // Table-bg nodes vanished on the light background and the default white
  // minimap background clashed with the dark page, so both follow the theme.
  const minimapNodeColor = useCallback(() => 'var(--rf-edge-stroke)', [])

  // Viewport culling (GH #121 perf, opt #2) — only turn on
  // onlyRenderVisibleElements once the board is large enough that skipping
  // off-screen node/edge rendering is worth React Flow's tradeoff (edges
  // whose both endpoints are off-screen get culled too). Off for small/
  // typical boards and for TableFocusOverlay's own nested canvas instance,
  // which never has more than a handful of nodes.
  const onlyRenderVisibleElements =
    mergedNodes.length > VIEWPORT_CULLING_NODE_THRESHOLD

  // Edge-ablation (GH #142). Subscribe to the tracker's `hideEdges` flag — it
  // flips only on an explicit HUD click (never the gesture hot path), so this
  // re-renders the canvas only on toggle. Honored solely when the caller opted
  // in via `enableEdgeAblation` (the main whiteboard canvas), so ablating the
  // main board leaves TableFocusOverlay's nested canvas untouched.
  const hideEdges = useSyncExternalStore(
    perfTracker.subscribe,
    () => perfTracker.getSnapshot().hideEdges,
    () => false,
  )
  // Merge relationship edges with connector edges (Phase 1) into the single
  // <ReactFlow edges> array. Connectors are additive — the ablation branch
  // is unchanged.
  const mergedEdges = useMemo(
    () => [...edges, ...connectorEdgesState],
    [edges, connectorEdgesState],
  )
  const effectiveEdges =
    enableEdgeAblation && hideEdges ? EMPTY_EDGES : mergedEdges

  const isValidConnection = useCallback<IsValidConnection>(
    (connection) => {
      const sourceNode = mergedNodes.find((n) => n.id === connection.source)
      const targetNode = mergedNodes.find((n) => n.id === connection.target)
      if (!sourceNode || !targetNode) return false
      return computeConnectionValidity({
        sourceId: sourceNode.id,
        targetId: targetNode.id,
        sourceType: sourceNode.type,
        targetType: targetNode.type,
        sourceHandle: connection.sourceHandle,
        targetHandle: connection.targetHandle,
        // Only meaningful for a shape/shape pair; on every other node type
        // these are genuinely absent, hence the loose read.
        sourceShapeKind: shapeKindOf(sourceNode),
        targetShapeKind: shapeKindOf(targetNode),
      })
    },
    [mergedNodes],
  )

  // Hybrid canvas rendering (GH #142 → canvas migration) is UNCONDITIONAL on
  // the main board (canvas-unconditional-default: the `?canvas=0` rollback
  // lever has been removed by design — rollback is now code-revert-only).
  // Only the main board is affected (same rationale as edge-ablation) — the
  // focus overlay keeps its DOM render path because it doesn't set
  // `enableEdgeAblation`.
  const canvasMode = enableEdgeAblation

  return (
    // CanvasModeContext wraps the whole nodes subtree (not just
    // <CanvasNodeLayer>) so TableNode — rendered deep inside <ReactFlow> via
    // nodeTypes, not passed props directly — can read `canvasMode` without
    // it being threaded through node `data` (which would force a re-key of
    // TableNode's custom memo comparator). Mirrors ForceFullDetailContext's
    // usage elsewhere in this tree.
    <CanvasModeContext.Provider value={canvasMode}>
      <CanvasEditContext.Provider value={canvasEditContextValue}>
        <div
          ref={wrapperRef}
          className={`react-flow-wrapper ${isConnecting ? 'is-connecting' : ''} ${isConnectingFromShape ? 'is-connecting-from-shape' : ''} ${isReconnectingSource ? 'is-reconnecting-source' : ''} ${spacePanning ? 'is-space-panning' : ''} ${className}`}
          // W1 (Hermes code review): `position: relative` makes this div
          // the containing block for ShapeDrawOverlay's `position:
          // absolute; inset: 0` child, so that child's box shares this
          // element's own top-left corner in viewport space — which is
          // exactly what lets the overlay convert raw pointer clientX/Y
          // into wrapper-relative CSS coordinates (see ShapeDrawOverlay's
          // gestureRef comment). Without this, the containing block fell
          // through to a `position: relative` ancestor further up
          // (ReactFlowWhiteboard's own wrapper div), whose top-left sits
          // below the route header and Toolbar — so the rubber-band draw
          // preview rendered that many pixels away from the actual cursor.
          style={{ width: '100%', height: '100%', position: 'relative' }}
          // LizMeter #83: the Toolbar's Reference item is dragged here and
          // dropped at an exact spot. onDragOver must preventDefault or the
          // browser never fires a drop at all. The screen point is converted
          // to flow coordinates here, where the React Flow instance lives, so
          // the caller only ever deals in canvas space.
          onDragOver={(event) => {
            if (!onReferenceDrop) return
            if (!event.dataTransfer.types.includes(REFERENCE_DRAG_MIME)) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
          }}
          onDrop={(event) => {
            if (!onReferenceDrop) return
            if (!event.dataTransfer.types.includes(REFERENCE_DRAG_MIME)) return
            event.preventDefault()
            onReferenceDrop(
              screenToFlowPosition({ x: event.clientX, y: event.clientY }),
            )
          }}
        >
          {/* Global SVG marker definitions for cardinality indicators */}
          <CardinalityMarkerDefs />
          {/* Static arrowhead marker defs for connectors and line/arrow shapes (D-9) */}
          <ConnectorMarkerDefs />

          <ReactFlow
            // Area/shape nodes are different node types merged behind/around
            // tables; React Flow resolves them at runtime via the `area`/
            // `shape` entries in nodeTypes. The cast keeps the strongly-typed
            // table handlers (onNodesChange<TableNodeType>) without
            // threading a union node type through the whole canvas.
            nodes={mergedNodes as unknown as typeof nodes}
            edges={effectiveEdges as unknown as typeof edges}
            // MUST stay false now that member tables are children of their area
            // (todo #55 follow-up). React Flow's default elevation raises an
            // interacted node's z-index AND, for a nested subtree, its parent's
            // — which put the AREA on top of its own members. The symptom was
            // nasty: after dragging a grouped table once, pressing that table
            // again grabbed the area instead, so the whole group moved and the
            // table looked stuck. Areas carry an explicit zIndex 0 and tables
            // sit above them; nothing may reorder that at runtime.
            elevateNodesOnSelect={false}
            onNodesChange={onNodesChange}
            // The selection holds every merged node type (see the cast on
            // `nodes` above), not only the TableNodeType React Flow is typed
            // with.
            onSelectionChange={({
              nodes: selectedNodes,
            }: {
              nodes: Array<Node>
            }) =>
              onSelectionChange?.(
                selectedNodes.filter(
                  (node): node is TableNodeType | ExternalTableNodeType =>
                    node.type === 'table' || node.type === 'externalTable',
                ),
              )
            }
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onConnectStart={onConnectStart}
            onConnectEnd={onConnectEnd}
            edgesReconnectable={!!onReconnect && interactive}
            onReconnect={onReconnect}
            onReconnectStart={onReconnectStart}
            onReconnectEnd={onReconnectEnd}
            isValidConnection={isValidConnection}
            onNodeClick={onNodeClick}
            onPaneClick={onPaneClick}
            onNodeMouseEnter={onNodeMouseEnter}
            onNodeMouseLeave={onNodeMouseLeave}
            onNodeDragStart={onNodeDragStart}
            onNodeDrag={onNodeDrag}
            onNodeDragStop={onNodeDragStop}
            // Perf tracker (GH #121 follow-up): pan/zoom gesture tagging. React
            // Flow has no pan/zoom callbacks wired otherwise — these read-only
            // handlers exist solely to tag the current gesture (noteMove disambiguates
            // pan vs zoom by scale change). All writes no-op unless recording.
            onMove={(_event, viewport) => perfTracker.noteMove(viewport.zoom)}
            onMoveEnd={() => perfTracker.clearGesture()}
            onNodesDelete={onNodesDelete}
            onEdgesDelete={onEdgesDelete}
            onBeforeDelete={onBeforeDelete}
            deleteKeyCode={DELETE_KEY_CODES}
            nodeTypes={memoizedNodeTypes}
            edgeTypes={memoizedEdgeTypes}
            nodesDraggable={nodesDraggable}
            // Space overrides whatever tool state the caller derived: the
            // modifier's whole contract is that a drag pans regardless of the
            // armed tool. `panOnDrag` itself stays the caller's single
            // writer — this composes it, it does not replace it.
            panOnDrag={spacePanning || panOnDrag}
            // KNOWN GAP — Shift held at the same time as space still opens a
            // selection box instead of panning. React Flow resolves the
            // selection key first (`panOnDrag: !selectionKeyPressed &&
            // panOnDrag` in its ZoomPane) and the only lever over that is
            // `selectionKeyCode`.
            //
            // Toggling it (`spacePanning ? null : 'Shift'`) was tried and
            // reverted: React Flow's `useKeyPress` effect tears its listeners
            // down when the key code changes but never resets `keyPressed`,
            // so switching keys mid-press latches "Shift is down" forever —
            // trading a marginal edge case for a stuck board. Left alone
            // deliberately.
            nodesConnectable={interactive}
            elementsSelectable={interactive}
            // A marquee may begin over an area that contains a table. Partial
            // selection keeps that table eligible rather than requiring the
            // user to fully enclose its parent area's bounds.
            selectionMode={SelectionMode.Partial}
            onlyRenderVisibleElements={onlyRenderVisibleElements}
            // LizMeter #83 tactical fix (2026-09-10): suppressed whenever an
            // initial-mount focus target is present, so it cannot win the
            // race against — and override — the focus-fit effect above (the
            // documented Root Cause). `initialFocusTableIdRef.current` is
            // latched at mount, so this suppression cannot flip mid-life.
            fitView={!initialFocusTableIdRef.current}
            fitViewOptions={fitViewOptions}
            minZoom={VIEWPORT_CONSTRAINTS.minZoom}
            maxZoom={VIEWPORT_CONSTRAINTS.maxZoom}
            panOnScroll={true}
            defaultEdgeOptions={DEFAULT_EDGE_OPTIONS}
            // LizMeter #53 fix: a dblclick retargeted to
            // div.react-flow__nodes (see CanvasEditContextValue's
            // registerEditPress doc comment) would otherwise still reach
            // React Flow's own default zoomOnDoubleClick behavior, throwing
            // the previously-overlaid table off-screen with an unwanted 2x
            // zoom+pan ("two tables overlapping"). Disabling it here removes
            // that side effect unconditionally, regardless of *why* a
            // dblclick got retargeted. Trade-off: double-click-to-zoom-in on
            // empty pane space is lost — the Controls zoom buttons remain.
            zoomOnDoubleClick={false}
          >
            <CanvasNodeLayer
              enabled={canvasMode}
              editingTableId={editingTableId}
            />
            <EdgeLabelTopLayer enabled={canvasMode} />
            {showControls && <Controls showInteractive={false} />}
            {showBackground && (
              <Background color="var(--rf-background-pattern)" gap={16} />
            )}
            {showMinimap && minimapExpanded && (
              <div className="minimap-backdrop" onClick={onMinimapCollapse} />
            )}
            {showMinimap && (
              <MiniMap
                nodeColor={minimapNodeColor}
                bgColor="var(--rf-background)"
                maskColor="rgba(0, 0, 0, 0.1)"
                pannable
                onClick={onMinimapClick}
                className={minimapExpanded ? 'minimap-focused' : undefined}
              />
            )}
          </ReactFlow>
          {/* H1: mounts ONLY while a draw tool is armed. pointer-events:none
              — see ShapeDrawOverlay's own module comment for the full
              wheel/zoom-survival mechanism. */}
          {isDrawGestureTool(activeTool) && (
            <ShapeDrawOverlay
              activeTool={activeTool}
              suspended={spacePanning}
              onCommit={(kind, rect, drag) => onDrawCommit?.(kind, rect, drag)}
              onDisarm={() => onDrawDisarm?.()}
            />
          )}
        </div>
      </CanvasEditContext.Provider>
    </CanvasModeContext.Provider>
  )
}
