// src/components/canvas/CanvasBoard.tsx
// The canvas surface (tactical plan Wave 3, step 9).
//
// One `<canvas>`, one draw loop, and a dirty flag. The loop schedules a frame
// ONLY when something changed — it is not a permanently running rAF that
// redraws 60 times a second whether or not the board moved. The plan's
// boundary analysis names a hidden tab burning CPU forever as a specific
// failure, so the loop is also torn down on `visibilitychange` and restarted
// when the tab comes back.
//
// This component owns every browser-supplied value the engine refuses to
// look up for itself: the 2D context, the viewport size, the device pixel
// ratio and the theme. `src/lib/canvas-engine/` stays free of React and DOM
// globals because they all arrive here and are passed down as arguments.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Hand,
  ImagePlus,
  MousePointer2,
  Search,
  Table,
  Type,
} from 'lucide-react'
import { TextInputProxy } from './TextInputProxy'
import { CanvasViewMenu } from './CanvasViewMenu'
import { ConnectorToolbar } from './ConnectorToolbar'
import { isPasteIntoField } from './paste-target'
import { SelectionToolbar, applyStyleChange } from './SelectionToolbar'
import { TextEditBar } from './TextEditBar'
import { SHAPE_TOOL_SHORTCUTS, useCanvasInput } from './use-canvas-input'
import { useFrameLoop } from './use-frame-loop'
import { useCanvasHighlight } from './use-canvas-highlight'
import { useCanvasImageInsert } from './use-canvas-image-insert'
import { useFlowAnimation } from './use-flow-animation'
import { useCanvasTestHook } from './canvas-test-hook'
import { withGroupFit } from './group-fit-callbacks'
import { SHAPE_TOOL_META } from './shape-tool-meta'
import { cardRoleLabelsOf } from './card-role-labels'
import { CanvasSearch } from './CanvasSearch'
import { CanvasExportControl } from './CanvasExportControl'
import { BoardStyleControl } from './BoardStyleControl'
import type {
  ClipboardEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from 'react'
import type { CanvasBoardSettings } from '@/data/canvas-board-settings'
import type { Camera } from '@/lib/canvas-engine/camera'
import type {
  CardLook,
  CardRoleLabels,
  DiagramStyle,
} from '@/lib/canvas-engine/render'
import type { CanvasFontSpec } from '@/lib/canvas-engine/render-target'
import type { WorldRect } from '@/lib/canvas-engine/hit-test'
import type { TableOp } from '@/lib/canvas-engine/table'
import type {
  CanvasConnectorRouting,
  CanvasElement,
  Scene,
} from '@/lib/canvas-engine/scene'
import type { CanvasElementRecord } from '@/data/models'
import type { CanvasTool } from './use-canvas-input'
import type { CanvasStyleChange } from './SelectionToolbar'
import type { ZOrderCommand } from '@/lib/canvas-engine/z-order'
import type { RenderFraming } from '@/lib/render/framing'
import type { CanvasAssetAccess } from '@/lib/canvas-asset/url'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import { useT } from '@/lib/i18n/use-t'
import { toEngineScene } from '@/lib/canvas-element-adapter'
import { resolvedBounds } from '@/lib/canvas-engine/hit-test'
import { planFrame } from '@/lib/render/framing'
import {
  drawScene,
  fittedTextHeight,
  fontSpecOf,
  measurerFor,
} from '@/lib/canvas-engine/render'
import { clampTextOpRowHeight } from '@/lib/canvas-engine/table-row-fit'
import { dotGridBackground } from '@/lib/canvas-engine/grid'
import { flowPath } from '@/lib/canvas-engine/flow-path'
import { CANVAS_SHAPE_KINDS, updateElement } from '@/lib/canvas-engine/scene'
import { planZOrder } from '@/lib/canvas-engine/z-order'
import { DEFAULT_CAMERA } from '@/lib/canvas-engine/camera'
import { focusOnRect } from '@/lib/canvas-engine/camera-focus'
import { imageCache } from '@/lib/canvas-asset/image-cache'
import { useTheme } from '@/hooks/use-theme'
import { usePerfTrackerEnabled } from '@/hooks/use-perf-tracker-enabled'
import { PerfTrackerPanel } from '@/components/whiteboard/PerfTrackerPanel'
import { perfTracker } from '@/lib/perf/perf-tracker'
import { useCollaboration } from '@/hooks/use-collaboration'
import { useBoardSettings } from '@/hooks/use-board-settings'
import { useCanvasElements } from '@/hooks/use-canvas-elements'
import { useCanvasUndo } from '@/hooks/use-canvas-undo'
import { useAuthContext } from '@/components/auth/AuthContext'
import { Button } from '@/components/ui/button'

interface CanvasBoardProps {
  /** Board this canvas belongs to — also the Socket.IO namespace segment. */
  boardId: string
  /** Human-readable board name used for downloaded files. */
  boardName?: string | null
  /** Authenticated user id, for the collaboration handshake. */
  userId: string
  /** The board's elements as loaded from the server, in paint order. */
  initialElements: Array<CanvasElementRecord>
  /** Board-level diagram settings as loaded from the server. */
  initialSettings?: CanvasBoardSettings
  /**
   * Viewers and public visitors get pan and zoom and nothing else. This is a
   * UI affordance only — the server re-checks the role on every mutation.
   *
   * Read-only does NOT mean disconnected: a viewer still joins the board and
   * still sees collaborators' edits arrive live. Only the tools are withheld.
   */
  readOnly?: boolean
  /**
   * Public share-link render path: no account, no session, and — the point —
   * NO Socket.IO connection is ever opened. The canvas namespace's handshake
   * authenticates a real session, so a public visitor could not join it
   * anyway; connecting would just retry and fail in a loop behind a
   * permanently red badge.
   *
   * Implies `readOnly`. It is a separate prop rather than a mode of it
   * because an authenticated VIEWER is read-only AND still live-syncs, which
   * is exactly the distinction that would be lost by merging the two.
   */
  isPublic?: boolean
  /**
   * Headless render path (MCP board images): frame the camera once from the
   * element bounds, report the result through `renderFraming.onFramed`, and
   * hide the search and export chrome so the screenshot shows only the board.
   */
  renderFraming?: RenderFraming
  /**
   * How this viewer proves it may read the board's uploaded images: the share
   * or render token the page was opened with. Omitted for a signed-in session,
   * whose cookie travels with every image request.
   */
  assetAccess?: CanvasAssetAccess
}

const NO_FLOW_IDS: ReadonlySet<string> = new Set()

/**
 * Element id -> the world rect `focusOnRect` speaks, or `null` when the
 * element is gone or (a connector) its path cannot be built.
 *
 * Connector-aware via `resolvedBounds` (canvas-cmd-k-search-panel tactical
 * plan, step 3a): a connector's own `x`/`y`/`width`/`height` are the 1x1
 * placeholder the storage columns demand and nothing else reads (see
 * `CanvasConnector`'s own doc comment) — its real bounds are its DRAWN path,
 * which `resolvedBounds` derives from its two endpoints' live geometry. For
 * every other kind this returns exactly what the old `toElementRect` did
 * (`bounds(element)`), so this is a strict improvement with no behaviour
 * change for non-connectors.
 */
function focusRectOf(scene: Scene, elementId: string): WorldRect | null {
  const element = scene.byId.get(elementId)
  return element ? resolvedBounds(scene, element) : null
}

interface ToolButton {
  id: CanvasTool
  labelKey: string
  shortcut: string
  Icon: typeof MousePointer2
}

/**
 * The palette, in order: the two navigation tools, then every shape kind the
 * engine knows about, then text.
 *
 * Derived from `CANVAS_SHAPE_KINDS` rather than listed by hand — the engine's
 * kind list is the one place a shape is declared, and a palette that had to
 * be edited separately is exactly how a kind ends up renderable but
 * unreachable.
 */
const TOOLS: ReadonlyArray<ToolButton> = [
  {
    id: 'select',
    labelKey: 'canvas.tool.select',
    shortcut: 'V',
    Icon: MousePointer2,
  },
  { id: 'pan', labelKey: 'canvas.tool.pan', shortcut: 'H', Icon: Hand },
  ...CANVAS_SHAPE_KINDS.map((kind): ToolButton => ({
    id: kind,
    labelKey: `canvas.shape.${kind}`,
    shortcut: SHAPE_TOOL_SHORTCUTS[kind].toUpperCase(),
    Icon: SHAPE_TOOL_META[kind].Icon,
  })),
  { id: 'text', labelKey: 'canvas.tool.text', shortcut: 'T', Icon: Type },
  {
    id: 'table',
    labelKey: 'canvas.tool.table',
    shortcut: 'Shift+T',
    Icon: Table,
  },
]

export function CanvasBoard({
  boardId,
  boardName,
  userId,
  initialElements,
  initialSettings,
  readOnly = false,
  isPublic = false,
  renderFraming,
  assetAccess = null,
}: CanvasBoardProps) {
  // A public visitor is always read-only. Derived here rather than trusted
  // from the caller so no future call site can pass `isPublic` and forget
  // `readOnly` and hand an anonymous visitor a working toolbar.
  const effectiveReadOnly = readOnly || isPublic
  const containerRef = useRef<HTMLDivElement | null>(null)
  const textInputRef = useRef<HTMLTextAreaElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null)

  const { resolvedTheme } = useTheme()
  const t = useT()
  // Seeded once. The route remounts this component on board change (`key`),
  // so there is no stale-board case to resync from; every subsequent change
  // arrives through useCanvasElements — locally, by ack, or by broadcast.
  const [scene, setScene] = useState<Scene>(() =>
    toEngineScene(initialElements),
  )
  const [camera, setCamera] = useState<Camera>(DEFAULT_CAMERA)
  const perfEnabled = usePerfTrackerEnabled()
  const cameraRef = useRef(camera)
  cameraRef.current = camera
  perfTracker.incRender() // no-op unless recording

  // Tag camera moves for the perf recorder: a zoom change is 'zoom', a pure
  // translate is 'pan'. A short quiet period ends the gesture. Drags are not
  // tagged here, so a dragged element's frames record as 'idle'.
  useEffect(() => {
    if (!perfEnabled) return
    perfTracker.noteMove(camera.zoom)
    const timer = window.setTimeout(() => perfTracker.clearGesture(), 150)
    return () => window.clearTimeout(timer)
  }, [camera, perfEnabled])
  const [tool, setTool] = useState<CanvasTool>('select')
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 })
  const [devicePixelRatio, setDevicePixelRatio] = useState(1)
  // Cmd/Ctrl+K search palette (canvas-cmd-k-search-panel tactical plan, step
  // 3b). Deliberately NOT gated on `effectiveReadOnly` — see the button and
  // the keydown binding below.
  const [searchOpen, setSearchOpen] = useState(false)

  const getMeasurer = useCallback((spec: CanvasFontSpec) => {
    const ctx = ctxRef.current
    return ctx ? measurerFor(ctx, spec) : null
  }, [])

  // ── collaboration ────────────────────────────────────────────────────────
  //
  // The socket-connected hook lives HERE and not in the route, matching how
  // useWhiteboardShapes sits inside ReactFlowWhiteboard. It has to: the scene
  // is this component's state, and optimistic apply, ack reconciliation and
  // rollback all write to it. Routing every pointermove through the route to
  // reach it would buy nothing and cost a render hop per frame.
  const { triggerSessionExpired } = useAuthContext()
  const { emit, on, off, connectionState } = useCollaboration(
    boardId,
    userId,
    triggerSessionExpired,
    !isPublic,
    'canvas',
  )

  // Board-level diagram settings: seeded from the loader, then kept live by
  // local edits (optimistic) and collaborators' `board:settings-updated`.
  const { settings, handleSettingsChange } = useBoardSettings({
    initialSettings,
    emit,
    on,
    off,
    connectionState,
  })
  const diagramStyle: DiagramStyle = settings.diagramStyle
  const flowDots = settings.flowDots
  // The canvas draws outside React, so the translated role names are handed
  // to the renderer as plain strings and follow a language switch via deps.
  const roleLabels = useMemo<CardRoleLabels>(() => cardRoleLabelsOf(t), [t])
  const cardLook = useMemo<CardLook>(
    () => ({ diagramStyle, theme: resolvedTheme }),
    [diagramStyle, resolvedTheme],
  )

  // Declared before useCanvasInput so the element-id remap can be handed to
  // useCanvasElements; the ref is filled immediately below.
  const remapRef = useRef<((from: string, to: string) => void) | null>(null)
  const handleIdReconciled = useCallback((from: string, to: string) => {
    remapRef.current?.(from, to)
  }, [])

  const {
    createElement,
    updateElements,
    deleteElements,
    applyTableOp,
    getRevision,
  } = useCanvasElements({
    boardId,
    enabled: true,
    initialElements,
    setScene,
    on,
    off,
    emit,
    onElementIdReconciled: handleIdReconciled,
  })

  // ── undo/redo reporting: focus + highlight (board-undo tactical plan,
  // Wave 4, step 12) ──────────────────────────────────────────────────────
  //
  // `sceneRef` reads the CURRENT scene inside `focusOnElement` without
  // making that callback (and everything downstream of it, including
  // `useCanvasUndo`'s own dependency array) unstable on every scene change —
  // the same ref-mirror pattern `use-canvas-input.ts`'s `latest` ref already
  // uses for the same reason.
  const sceneRef = useRef(scene)
  useEffect(() => {
    sceneRef.current = scene
  })

  const { highlight, trigger: triggerHighlight } = useCanvasHighlight()

  const focusOnElement = useCallback(
    (elementId: string, rect?: WorldRect | null) => {
      // `rect` is supplied by `useCanvasUndo` on every SUCCESS (headed-
      // browser BUG-2): it is the element's state AFTER the write this call
      // reports on, known authoritatively and immediately by the hook that
      // just issued that write. Reading `sceneRef` here instead — as this
      // callback used to do unconditionally — raced the scene's own
      // `setScene` call: `sceneRef` only catches up on the NEXT render's
      // `useEffect`, so it still held the PRE-write position at the exact
      // moment this callback ran, and the camera panned there instead.
      // `rect === undefined` (a REFUSAL — nothing was written) is the one
      // case with no authoritative post-write value to hand over; the live
      // scene is the correct, and only available, source for it.
      const target =
        rect === undefined ? focusRectOf(sceneRef.current, elementId) : rect
      // Nothing to bring into view or highlight — either a refusal whose
      // target was deleted, or a successful undo/redo that left no element
      // behind (undoing a create; redoing a delete).
      if (!target) return
      setCamera((prev) => focusOnRect(prev, viewportSize, target))
      triggerHighlight(elementId)
    },
    [triggerHighlight, viewportSize],
  )

  // An undo or redo of a cell edit must not shrink a row below the text of the
  // row's other cells; only the client can measure it.
  const clampTableOp = useCallback(
    (elementId: string, op: TableOp) =>
      clampTextOpRowHeight(
        sceneRef.current.byId.get(elementId),
        op,
        getMeasurer,
      ),
    [getMeasurer],
  )

  // Owns the undo/redo stack (board-undo tactical plan, Wave 3). Its
  // `callbacks` IS the recording surface: it wraps createElement/
  // updateElements/deleteElements, so wiring it in place of those three
  // directly is what turns "gesture committed" into "gesture undoable".
  const {
    callbacks: undoCallbacks,
    undo,
    redo,
  } = useCanvasUndo({
    boardId,
    readOnly: effectiveReadOnly,
    createElement,
    updateElements,
    deleteElements,
    getRevision,
    applyTableOp,
    clampTableOp,
    onAffectedElement: focusOnElement,
  })

  // Persist on gesture END. `useCanvasInput` calls these on pointerup and on
  // text commit and nowhere else, which is what keeps a drag from writing
  // sixty times a second. Every edit first grows the group frames it pushed
  // members out of (`withGroupFit`), inside the same write and undo entry.
  const fittedCallbacks = useMemo(
    () => withGroupFit(undoCallbacks, () => sceneRef.current, setScene),
    [undoCallbacks],
  )
  const callbacks = effectiveReadOnly ? undefined : fittedCallbacks

  /**
   * Change the fill or stroke of every selected shape.
   *
   * Structurally identical to `handleRoutingChange` above, and for the same
   * reasons: the LOCAL scene is written first so the shapes repaint on the
   * next frame (`updateElements` applies nothing optimistically — it only
   * reconciles on ack), and the write goes through `callbacks.onUpdate` so
   * the edit lands on the undo stack like every other one.
   *
   * The one difference is arity. A routing change is always one connector; a
   * restyle is however many shapes are selected, so both the optimistic
   * writes and the `onUpdate` call are batched — ONE call, therefore one undo
   * entry, per the one-gesture-one-entry rule.
   */
  const handleStyleChange = useCallback(
    (targets: Array<CanvasElement>, change: CanvasStyleChange) => {
      const updated = targets.map((element) => {
        const style = applyStyleChange(element.style, change)
        const restyled = { ...element, style }
        // A `text` element is only as tall as its label, so a larger or
        // bolder style grows it to fit (never shrinks it). Shapes keep the
        // size the user gave them. Height rides in the same update, so one
        // undo restores both.
        if (element.kind !== 'text') return restyled
        const measure = getMeasurer(fontSpecOf(style))
        if (!measure) return restyled
        const fitted = fittedTextHeight(restyled, measure)
        return fitted > element.height
          ? { ...restyled, height: fitted }
          : restyled
      })
      setScene((prev) => {
        let next = prev
        for (const element of updated) {
          if (!next.byId.has(element.id)) continue
          next = updateElement(next, element.id, {
            style: element.style,
            height: element.height,
          })
        }
        return next
      })
      // `targets` is the pre-state, captured before the change — undo's
      // inverse writes it back. Same rule every gesture in
      // use-canvas-input.ts follows.
      callbacks?.onUpdate?.(updated, targets, 'style')
    },
    [callbacks, getMeasurer],
  )

  const input = useCanvasInput({
    canvasRef,
    containerRef,
    textInputRef,
    scene,
    setScene,
    camera,
    setCamera,
    tool,
    setTool,
    readOnly: effectiveReadOnly,
    getMeasurer,
    callbacks,
    onStyleChange: handleStyleChange,
    cardLook,
  })

  remapRef.current = input.remapElementId

  // Pictures arrive three ways (toolbar, drop, paste) and all use one path.
  // Read-only boards get none of them.
  const imageInsert = useCanvasImageInsert({
    boardId,
    enabled: !effectiveReadOnly,
    camera,
    containerRef,
    sceneRef,
    setScene,
    setSelectedIds: input.setSelectedIds,
    onCreate: callbacks?.onCreate,
  })
  const { pasteImages } = imageInsert
  const { pasteElements } = input
  // Ctrl/Cmd+V reaches the board as a DOM `paste` event. An image on the
  // clipboard becomes an image element; anything else pastes the copied
  // elements. While a label is edited the text proxy owns the paste, and a
  // paste into any other field (a popover input) belongs to that field.
  const handleBoardPaste = useCallback(
    (event: ClipboardEvent<HTMLDivElement>) => {
      if (input.editing !== null) return
      if (isPasteIntoField(event.target)) return
      if (pasteImages(event)) return
      pasteElements()
    },
    [input.editing, pasteElements, pasteImages],
  )

  /**
   * A search-palette result was picked (canvas-cmd-k-search-panel tactical
   * plan, step 3b): select the target, pan the camera to it and pulse it.
   *
   * `focusOnElement`, called with no explicit `rect`, already does both
   * halves of that on its own — `focusOnRect` pans, `triggerHighlight`
   * pulses — because search and undo/redo should report a jump the exact
   * same way. Only the selection write is new here.
   *
   * The explicit re-focus of `containerRef` matters: the dialog was opened by
   * a keystroke, not by a trigger element, so Radix has nothing to restore
   * focus to on close — without this, board shortcuts would stay dead until
   * the next click.
   */
  const handleSearchSelect = useCallback(
    (elementId: string) => {
      input.setSelectedIds(new Set([elementId]))
      focusOnElement(elementId)
      containerRef.current?.focus({ preventScroll: true })
    },
    [focusOnElement, input],
  )

  /**
   * Change a connector's routing (tactical plan, Wave 5, step 15).
   *
   * Two writes, in the order every other gesture uses: the LOCAL scene first
   * so the line re-routes on the next frame, then the recording surface.
   * `updateElements` (in `useCanvasElements`) deliberately applies nothing
   * optimistically — it only reconciles on ack and rolls back on refusal —
   * so without the `setScene` here the picker would appear to do nothing for
   * a whole round trip.
   *
   * It goes through `callbacks.onUpdate`, NOT `updateElements` directly. Both
   * end at the same emit, but only the recording surface pushes an undo
   * entry, and a routing change that `Ctrl+Z` could not reverse would be the
   * one board edit that behaves differently from the rest. No new undo
   * machinery is needed for it — it is an ordinary single-element `update`.
   */
  const handleRoutingChange = useCallback(
    (element: CanvasElement, routing: CanvasConnectorRouting) => {
      if (!element.connector) return
      const updated: CanvasElement = {
        ...element,
        connector: { ...element.connector, routing },
      }
      setScene((prev) =>
        prev.byId.has(element.id)
          ? updateElement(prev, element.id, { connector: updated.connector })
          : prev,
      )
      // `before` is the element as it stood BEFORE the change — undo's
      // inverse writes it back, and capturing it here (rather than re-reading
      // the scene after `setScene`) is the same pre-state rule every gesture
      // in use-canvas-input.ts follows.
      callbacks?.onUpdate?.([updated], [element], 'routing')
    },
    [callbacks],
  )

  /**
   * Move the selection to the front or the back of the paint order.
   *
   * Same two writes in the same order as `handleStyleChange` and
   * `handleRoutingChange`: the local scene first so the stack re-paints on the
   * next frame, then the recording surface so `Ctrl+Z` can reverse it.
   *
   * `planZOrder` decides WHICH rows change and to what — one plan, used for
   * the optimistic write, the persisted write and the undo pre-state, so the
   * three cannot disagree. An empty plan (the selection is already at that
   * end) writes nothing at all rather than pushing an undo entry that reverses
   * to itself.
   */
  const handleArrange = useCallback(
    (targets: Array<CanvasElement>, command: ZOrderCommand) => {
      const plan = planZOrder(
        sceneRef.current,
        new Set(targets.map((element) => element.id)),
        command,
      )
      if (plan.length === 0) return
      const byId = new Map(targets.map((element) => [element.id, element]))
      const before: Array<CanvasElement> = []
      const updated: Array<CanvasElement> = []
      for (const change of plan) {
        const element = byId.get(change.id)
        if (!element) continue
        before.push(element)
        updated.push({ ...element, zIndex: change.zIndex })
      }
      if (updated.length === 0) return
      setScene((prev) => {
        let next = prev
        for (const element of updated) {
          if (!next.byId.has(element.id)) continue
          next = updateElement(next, element.id, { zIndex: element.zIndex })
        }
        return next
      })
      callbacks?.onUpdate?.(updated, before, 'z-order')
    },
    [callbacks, setScene],
  )

  // ── context ──────────────────────────────────────────────────────────────
  useEffect(() => {
    ctxRef.current = canvasRef.current?.getContext('2d') ?? null
  }, [])

  // ── viewport size ────────────────────────────────────────────────────────
  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0].contentRect
      setViewportSize({ width: rect.width, height: rect.height })
    })
    observer.observe(container)
    return () => observer.disconnect()
  }, [])

  // ── device pixel ratio ───────────────────────────────────────────────────
  //
  // Read here and passed to the renderer, not read inside it. It also has to
  // be WATCHED: dragging the window to a display with a different ratio (or
  // changing the OS zoom) fires this and nothing else, and without it the
  // board turns blurry until the next resize.
  useEffect(() => {
    const update = () => setDevicePixelRatio(window.devicePixelRatio || 1)
    update()
    const query = window.matchMedia(
      `(resolution: ${window.devicePixelRatio || 1}dppx)`,
    )
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [devicePixelRatio])

  // ── search palette keybinding ────────────────────────────────────────────
  //
  // Cmd/Ctrl+K opens the search palette from anywhere on the board. Copies
  // ReactFlowWhiteboard.tsx's own binding verbatim in behaviour, so the two
  // surfaces feel like one product: `preventDefault()` suppresses the
  // browser's own Ctrl+K (URL/search bar), and the binding is skipped while
  // typing in a form field so the key still works normally there.
  //
  // The TEXTAREA guard is load-bearing here specifically: `TextInputProxy`
  // renders a real `<textarea>` and holds focus for the whole of a canvas
  // text edit, so this is what keeps Cmd/Ctrl+K from hijacking a keystroke
  // mid-typing.
  //
  // Bound UNCONDITIONALLY — not gated on `effectiveReadOnly` — because search
  // is available to viewers and public share-link visitors too (Locked
  // Decision 3): its button lives outside the editors-only tool palette, and
  // this binding has to match.
  //
  // `k` collides with nothing else this board binds: `SHAPE_TOOL_SHORTCUTS`
  // is `r`/`o`/`d`/`g`, and `handleBoardKeyDown` below claims only `z`/`y`
  // under a modifier.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return
      if (event.key.toLowerCase() !== 'k') return

      const target = event.target as HTMLElement | null
      const tag = target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || target?.isContentEditable) {
        return
      }

      event.preventDefault()
      setSearchOpen(true)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  // ── the draw loop ────────────────────────────────────────────────────────

  const viewport = useMemo(
    () => ({ ...viewportSize, devicePixelRatio }),
    [devicePixelRatio, viewportSize],
  )

  // The flow path follows the hovered shape, else the single selected shape,
  // and is off while a gesture is in flight. Card style only.
  const flowAnchorId = useMemo(() => {
    if (diagramStyle !== 'card' || input.gestureActive) return null
    const current = input.displayScene
    const hovered = input.hoveredId ? current.byId.get(input.hoveredId) : null
    if (hovered && !hovered.connector) return hovered.id
    if (input.selectedIds.size !== 1) return null
    const [selectedId] = input.selectedIds
    const selected = current.byId.get(selectedId)
    return selected && !selected.connector ? selected.id : null
  }, [
    diagramStyle,
    input.displayScene,
    input.gestureActive,
    input.hoveredId,
    input.selectedIds,
  ])
  const flowPathOfAnchor = useMemo(
    () => (flowAnchorId ? flowPath(input.displayScene, flowAnchorId) : null),
    [flowAnchorId, input.displayScene],
  )
  const hasConnectors = useMemo(
    () => input.displayScene.elements.some((element) => element.connector),
    [input.displayScene],
  )
  // Typing or marquee-selecting drops the lit path (see `drawScene`), so the
  // path-mode dots stop with it.
  const pathActive =
    flowPathOfAnchor !== null &&
    flowPathOfAnchor.connectors.size > 0 &&
    !input.editing &&
    !input.marquee
  const dotPhase = useFlowAnimation({
    diagramStyle,
    flowDots,
    pathActive,
    hasConnectors,
  })
  const flow = useMemo(
    () =>
      diagramStyle === 'card'
        ? {
            elements: pathActive ? flowPathOfAnchor.elements : NO_FLOW_IDS,
            connectors: pathActive ? flowPathOfAnchor.connectors : NO_FLOW_IDS,
            dotPhase,
          }
        : null,
    [diagramStyle, dotPhase, flowPathOfAnchor, pathActive],
  )

  const selection = useMemo(
    () => ({
      flow,
      ids: input.selectedIds,
      marquee: input.marquee,
      draft: input.draft,
      // Creation-handle affordances (canvas quick-create-handles tactical
      // plan, Wave 4). `hoveredId` is what puts handles on an element nobody
      // has selected; `quickCreate` is the in-flight rubber band. Both are
      // pure render inputs — `use-canvas-input` owns the gesture, this only
      // hands the renderer what it already decided.
      hoveredId: input.hoveredId,
      quickCreate: input.quickCreate,
      // What a dragged connector end would attach to, so the renderer can
      // answer "will this connect, and where?" during the drag.
      connectorAttach: input.connectorAttach,
      // The red lines that report "these edges line up" during a drag or a
      // resize. Chrome only — they are recomputed per frame, never stored on
      // an element and never broadcast (see `alignment.ts`).
      alignmentGuides: input.alignmentGuides,
      editing: input.editing
        ? {
            elementId: input.editing.elementId,
            caret: input.displayCaret,
            anchor: input.displayAnchor,
            caretVisible: input.caretVisible,
            cell: input.editing.cell ?? null,
          }
        : null,
      tableSelection: input.tableSelection,
      tableAffordance: input.tableAffordance,
      tableGrips: input.tableGrips,
      // Post-undo/redo highlight pulse (Wave 4, step 12). Folded into
      // `selection` rather than passed to `drawScene` separately: this
      // object already drives the dirty-flag `useEffect` below, so a new
      // `intensity` value on every animation tick re-fires it and keeps the
      // pulse redrawing — no direct call into `useFrameLoop` needed here.
      highlight,
    }),
    [
      flow,
      highlight,
      input.alignmentGuides,
      input.caretVisible,
      input.displayCaret,
      input.displayAnchor,
      input.draft,
      input.editing,
      input.tableSelection,
      input.tableAffordance,
      input.tableGrips,
      input.connectorAttach,
      input.hoveredId,
      input.marquee,
      input.quickCreate,
      input.selectedIds,
    ],
  )

  /**
   * The dot grid, as a CSS layer UNDER the canvas rather than as draw calls
   * inside it.
   *
   * The canvas clears to transparent every frame (see `drawScene`), so a
   * background painted on the element behind it shows through untouched. That
   * buys three things: the browser composites the repeating tile once instead
   * of the renderer emitting a fill per dot on every full redraw, the grid
   * follows light/dark through the same `resolvedTheme` the renderer uses,
   * and exported images carry no grid — which is what FigJam does too.
   */
  const gridStyle = useMemo(
    () => dotGridBackground(camera, resolvedTheme),
    [camera, resolvedTheme],
  )

  const cullEnabled = renderFraming === undefined

  const draw = useCallback(() => {
    const ctx = ctxRef.current
    if (!ctx || viewport.width === 0 || viewport.height === 0) return
    drawScene(ctx, input.displayScene, camera, viewport, selection, {
      theme: resolvedTheme,
      diagramStyle,
      flowDots,
      roleLabels,
      assetAccess,
      // A server render takes the whole framed scene, never a culled one.
      cull: cullEnabled,
    })
  }, [
    assetAccess,
    camera,
    diagramStyle,
    flowDots,
    cullEnabled,
    input.displayScene,
    resolvedTheme,
    roleLabels,
    selection,
    viewport,
  ])

  // The loop lives in its own hook so its LIFECYCLE is testable without a 2D
  // context — see use-frame-loop.test.ts. A stale frame id surviving a
  // cleanup used to wedge it shut permanently, and nothing below e2e caught
  // that until the board was opened in a real browser.
  const { requestRedraw } = useFrameLoop(draw)

  // A picture that finished loading (or failed) changes what the next frame
  // draws, and nothing else on the board has moved.
  useEffect(() => imageCache.subscribe(requestRedraw), [requestRedraw])

  // The dirty flag itself: a frame is requested when — and only when — one of
  // the inputs to `drawScene` actually changed.
  useEffect(() => {
    requestRedraw()
  }, [
    camera,
    input.displayScene,
    requestRedraw,
    resolvedTheme,
    diagramStyle,
    roleLabels,
    selection,
    viewport,
  ])

  // Development / e2e only. Canvas content has no DOM, so this is what makes
  // an end-to-end assertion about a specific element possible at all. Absent
  // from production builds — see canvas-test-hook.ts.
  useCanvasTestHook({
    boardId,
    scene: input.displayScene,
    camera,
    // The SAME object `drawScene` was just handed, so the hook can resolve
    // the creation-handle target with the renderer's own rules rather than a
    // second copy of them.
    selection,
    tool,
    readOnly: effectiveReadOnly,
  })

  // Headless render framing: applied exactly once, as soon as the viewport has
  // a measured size. The scene is final at that point because a render page
  // passes the complete element list and opens no socket.
  const framedRef = useRef(false)
  useEffect(() => {
    if (!renderFraming || framedRef.current) return
    if (viewportSize.width === 0 || viewportSize.height === 0) return
    framedRef.current = true
    const rects = new Map<string, WorldRect>()
    for (const element of scene.elements) {
      const rect = resolvedBounds(scene, element)
      if (rect) rects.set(element.id, rect)
    }
    const plan = planFrame({
      mode: renderFraming.mode,
      focusIds: renderFraming.focusIds,
      tile: renderFraming.tile,
      rects,
      viewport: viewportSize,
    })
    if (!('error' in plan)) setCamera(plan.camera)
    renderFraming.onFramed(plan)
  }, [renderFraming, scene, viewportSize])

  // ── interaction plumbing ─────────────────────────────────────────────────

  const { onPointerDown, ...restCanvasHandlers } = input.canvasHandlers

  const handleCanvasPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      // Move keyboard focus to the board so shortcuts and the space-pan
      // modifier work after a click. When an edit is in flight this also
      // blurs the text proxy, which is what commits it.
      //
      // Not when the press lands on the text being edited: that press places
      // the caret or drags a selection, and moving focus would end the edit.
      if (!input.isPointerOnEditedText(event)) {
        containerRef.current?.focus({ preventScroll: true })
      }
      onPointerDown(event)
    },
    [input, onPointerDown],
  )

  // Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z or Ctrl+Y redo (board-undo tactical
  // plan, Wave 3, step 10). Gated on `effectiveReadOnly` so a viewer or an
  // anonymous share-link visitor gets nothing — matching every other
  // mutation gate on this board.
  //
  // Gated on `input.editing === null` for the SAME reason the container's
  // own `onBoardKeyDown` early-returns while editing (use-canvas-input.ts):
  // the container is an ANCESTOR of the text proxy, so a keydown from the
  // focused textarea bubbles into here. Text editing keeps its own NATIVE
  // undo (the browser's own Ctrl+Z on a focused textarea) — checking
  // `input.editing` before calling `preventDefault()`/`undo()`/`redo()`
  // means that native behaviour is never suppressed, and a board-level undo
  // entry is never consumed by a keystroke meant for the text being typed.
  const handleBoardKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (
        !effectiveReadOnly &&
        input.editing === null &&
        (event.ctrlKey || event.metaKey)
      ) {
        const key = event.key.toLowerCase()
        if (key === 'z' && !event.shiftKey) {
          event.preventDefault()
          undo()
          return
        }
        if ((key === 'z' && event.shiftKey) || key === 'y') {
          event.preventDefault()
          redo()
          return
        }
      }
      input.boardHandlers.onKeyDown(event)
    },
    [effectiveReadOnly, input.boardHandlers, input.editing, redo, undo],
  )

  return (
    <div
      ref={containerRef}
      className="relative h-full w-full overflow-hidden bg-background outline-none"
      tabIndex={0}
      role="application"
      aria-label={t('canvas.board.ariaLabel')}
      {...input.boardHandlers}
      onKeyDown={handleBoardKeyDown}
      onPaste={handleBoardPaste}
      {...imageInsert.dropHandlers}
    >
      {/* The dot grid. Behind the canvas in DOM order, which is what puts it
          behind it on screen — both are `absolute inset-0`, and the canvas
          clears to transparent, so the dots show through the board. It is
          decorative and never a pointer target: every gesture belongs to the
          canvas above it. */}
      <div
        aria-hidden="true"
        data-testid="canvas-dot-grid"
        className="pointer-events-none absolute inset-0"
        style={gridStyle}
      />

      {/* The table context menu. The trigger is switched on only while a
          right-click has landed on a table cell (`input.tableMenu`), so every
          other right-click keeps the browser's own menu. */}
      <ContextMenu>
        <ContextMenuTrigger
          asChild
          disabled={effectiveReadOnly || input.tableMenu === null}
        >
          <canvas
            ref={canvasRef}
            className="absolute inset-0 h-full w-full"
            // `touch-action: none` is what makes pointer capture work on touch
            // and pen: without it the browser claims the gesture for scrolling
            // and the board never sees a pointermove.
            style={{ cursor: input.cursor, touchAction: 'none' }}
            // Suppress the browser's native focus-on-mousedown. The canvas is not
            // focusable, so the browser walks up and focuses the nearest focusable
            // ancestor — this component's container, which carries `tabIndex={0}`
            // for keyboard shortcuts. That happened AFTER the text tool had
            // already focused the off-screen proxy, blurring it, committing an
            // empty element and discarding it: the text tool could never create
            // anything, and every later keystroke hit the container and fired
            // tool shortcuts instead of typing.
            //
            // preventDefault on `mousedown` suppresses focus and text selection
            // only. `click` and `dblclick` still fire (double-click-to-edit keeps
            // working), pointer events and pointer capture are untouched. Focus is
            // now entirely ours to place: the container on a plain click, the
            // proxy while an edit is open.
            onMouseDown={(event) => event.preventDefault()}
            onPointerDown={handleCanvasPointerDown}
            {...restCanvasHandlers}
          />
        </ContextMenuTrigger>
        <ContextMenuContent
          aria-label={t('canvas.tableMenu.aria')}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            containerRef.current?.focus({ preventScroll: true })
          }}
        >
          <ContextMenuItem
            disabled={!input.tableMenu?.canInsertRow}
            onSelect={() => input.onTableMenuAction('insertRowAbove')}
          >
            {t('canvas.tableMenu.insertRowAbove')}
          </ContextMenuItem>
          <ContextMenuItem
            disabled={!input.tableMenu?.canInsertRow}
            onSelect={() => input.onTableMenuAction('insertRowBelow')}
          >
            {t('canvas.tableMenu.insertRowBelow')}
          </ContextMenuItem>
          <ContextMenuItem
            disabled={!input.tableMenu?.canInsertCol}
            onSelect={() => input.onTableMenuAction('insertColLeft')}
          >
            {t('canvas.tableMenu.insertColLeft')}
          </ContextMenuItem>
          <ContextMenuItem
            disabled={!input.tableMenu?.canInsertCol}
            onSelect={() => input.onTableMenuAction('insertColRight')}
          >
            {t('canvas.tableMenu.insertColRight')}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem
            disabled={!input.tableMenu?.canDeleteRow}
            onSelect={() => input.onTableMenuAction('deleteRow')}
          >
            {t('canvas.tableMenu.deleteRow')}
          </ContextMenuItem>
          <ContextMenuItem
            disabled={!input.tableMenu?.canDeleteCol}
            onSelect={() => input.onTableMenuAction('deleteCol')}
          >
            {t('canvas.tableMenu.deleteCol')}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem
            onSelect={() => input.onTableMenuAction('clearCells')}
          >
            {t('canvas.tableMenu.clearCells')}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      {/* The routing picker (tactical plan, Wave 5). Rendered
          unconditionally — it decides for itself whether there is a single
          selected, drawable connector to be about, so the condition lives in
          one testable place rather than as a chain of `&&` here. */}
      <ConnectorToolbar
        scene={input.displayScene}
        selectedIds={input.selectedIds}
        camera={camera}
        readOnly={effectiveReadOnly}
        onRoutingChange={handleRoutingChange}
      />

      {/* Fill and stroke for the selected shapes. Rendered unconditionally
          for the same reason the routing picker is — it decides for itself
          whether there are shapes to be about, so the condition lives in one
          testable place (`shapeStyleTargets`) rather than as a chain of `&&`
          here. The two bars cannot collide: this one needs at least one
          selected SHAPE, and the routing picker needs a selection of exactly
          one CONNECTOR. */}
      <SelectionToolbar
        scene={input.displayScene}
        selectedIds={input.selectedIds}
        camera={camera}
        readOnly={effectiveReadOnly}
        editingElementId={input.editing?.elementId ?? null}
        onStyleChange={handleStyleChange}
        onArrange={handleArrange}
        onDuplicate={input.duplicateSelection}
        onGroup={input.groupSelection}
        onUngroup={input.ungroupSelection}
        onChecklist={input.toggleChecklist}
        diagramStyle={diagramStyle}
        tableSelection={input.tableSelection}
        onTableOp={input.issueTableOp}
      />

      <TextEditBar
        scene={input.displayScene}
        editing={input.editing}
        camera={camera}
        readOnly={effectiveReadOnly}
        onPick={input.applyEditStyle}
        onChecklist={input.applyEditChecklist}
      />

      <TextInputProxy
        inputRef={textInputRef}
        active={input.editing !== null}
        caretScreenPoint={input.caretScreenPoint}
        onInsertText={input.textInput.insertText}
        onCompositionChange={input.textInput.setComposition}
        onKeyDown={input.textInput.onEditingKeyDown}
        onCopy={input.textInput.onEditingCopy}
        onCut={input.textInput.onEditingCut}
        onBlur={input.textInput.commitEditing}
      />

      {/* `input.displayScene`, not `scene` — it is what the renderer is
          handed, so the palette can never index something the board is not
          currently drawing. */}
      <CanvasSearch
        open={searchOpen}
        onOpenChange={setSearchOpen}
        scene={input.displayScene}
        onSelectElement={handleSearchSelect}
      />

      {/* Live-sync state. Shown for authenticated viewers too: a read-only
          member still receives collaborators' edits, so "am I connected?" is
          as relevant to them as it is to an editor.

          Hidden on the public share path, where no socket is opened at all —
          the badge would sit permanently on "Disconnected" and read as a
          fault rather than as the intended design. */}
      {!isPublic && (
        <div
          className="absolute right-4 top-4 rounded-md border bg-background/90 px-2 py-1 text-xs font-medium shadow-sm backdrop-blur-sm"
          role="status"
          aria-live="polite"
        >
          <span
            className={
              connectionState === 'connected'
                ? 'text-green-600 dark:text-green-400'
                : connectionState === 'connecting'
                  ? 'text-yellow-600 dark:text-yellow-400'
                  : 'text-red-600 dark:text-red-400'
            }
          >
            {connectionState === 'connected'
              ? t('layout.connection.connected')
              : connectionState === 'connecting'
                ? t('layout.connection.connecting')
                : t('layout.connection.disconnected')}
          </span>
        </div>
      )}

      {imageInsert.dropActive && (
        <div
          aria-hidden="true"
          data-testid="canvas-image-drop-highlight"
          className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-primary bg-primary/10"
        >
          <span className="rounded-md bg-background/90 px-3 py-1.5 text-sm font-medium shadow-sm">
            {t('canvas.image.dropHint')}
          </span>
        </div>
      )}

      {!effectiveReadOnly && (
        <div
          className="absolute left-4 top-4 flex gap-1 rounded-md border bg-background/90 p-1 shadow-sm backdrop-blur-sm"
          role="toolbar"
          aria-label={t('canvas.board.toolsAria')}
        >
          {TOOLS.map(({ id, labelKey, shortcut, Icon }) => (
            <Button
              key={id}
              type="button"
              size="icon"
              variant={tool === id ? 'default' : 'ghost'}
              aria-label={`${t(labelKey)} (${shortcut})`}
              aria-pressed={tool === id}
              title={`${t(labelKey)} (${shortcut})`}
              onClick={() => setTool(id)}
            >
              <Icon className="h-4 w-4" />
            </Button>
          ))}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label={t('canvas.tool.image')}
            title={t('canvas.tool.image')}
            data-testid="canvas-image-tool"
            onClick={imageInsert.openPicker}
          >
            <ImagePlus className="h-4 w-4" />
          </Button>
          <input
            ref={imageInsert.pickerRef}
            type="file"
            multiple
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            data-testid="canvas-image-input"
            tabIndex={-1}
            onChange={imageInsert.onPickerChange}
          />
        </div>
      )}

      {perfEnabled && (
        <div className="pointer-events-none absolute inset-0 top-10">
          <PerfTrackerPanel
            getZoom={() => cameraRef.current.zoom}
            getItemCount={() => input.displayScene.elements.length}
            showEdgeToggle={false}
          />
        </div>
      )}

      {/* The search button. OUTSIDE the `!effectiveReadOnly` tool-palette
          block above (Locked Decision 3) so viewers and public share-link
          visitors get it too — the same posture the connection badge takes.
          Placed below the tool palette rather than beside it so it collides
          with neither that palette (top-left) nor the connection badge
          (top-right). */}
      {!renderFraming && (
        <div className="absolute left-4 top-16 flex gap-1 rounded-md border bg-background/90 p-1 shadow-sm backdrop-blur-sm">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label={t('canvas.board.searchAria')}
            title={t('canvas.board.searchAria')}
            onClick={() => setSearchOpen(true)}
          >
            <Search className="h-4 w-4" />
          </Button>
          <BoardStyleControl
            settings={settings}
            readOnly={effectiveReadOnly}
            onChange={handleSettingsChange}
          />
          <CanvasViewMenu />
          <CanvasExportControl
            scene={input.displayScene}
            theme={resolvedTheme}
            diagramStyle={diagramStyle}
            filename={boardName}
            assetAccess={assetAccess}
            getBackgroundColor={() =>
              containerRef.current
                ? getComputedStyle(containerRef.current).backgroundColor
                : resolvedTheme === 'dark'
                  ? '#020617'
                  : '#ffffff'
            }
          />
        </div>
      )}
    </div>
  )
}
