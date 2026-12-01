// src/components/canvas/canvas-test-hook.ts
// The `window.__canvasEngine` end-to-end test hook (tactical plan Wave 5,
// step 16).
//
// Canvas content is invisible to DOM selectors: there are no nodes, no
// data-testid attributes, nothing for Playwright to query. Without this hook
// an e2e spec could only assert on pixels, which tells you something was
// painted but never WHAT. This publishes the engine's own state — the scene
// and the camera — so a spec can assert an element's id, kind, geometry and
// text directly.
//
// It is NOT shipped to users. The publish is gated on `import.meta.env.DEV`,
// which Vite statically replaces with `false` in a production build, leaving
// the body unreachable and dead-code-eliminated. `VITE_E2E_HOOKS=1` is the
// escape hatch for running the suite against a production-style build.
// Verified empirically against `bun run build` — see the Wave 5 notes; the
// string `__canvasEngine` appears nowhere in the client bundle.

import { useEffect } from 'react'
import type { Camera, Point } from '@/lib/canvas-engine/camera'
import type { CanvasElement, Scene } from '@/lib/canvas-engine/scene'
import type {
  ConnectorEnd,
  CreationHandleDirection,
  RenderSelection,
  ScreenRect,
} from '@/lib/canvas-engine/render'
import type { CanvasTool } from './use-canvas-input'
import type { CanvasTable } from '@/lib/canvas-engine/table'
import {
  connectorBendRect,
  connectorEndpointRects,
  creationHandleRects,
  creationHandleTarget,
  worldRectToScreen,
} from '@/lib/canvas-engine/render'
import {
  selectionCells,
  tableCellRects as tableCellRectsOf,
} from '@/lib/canvas-engine/table'
import { connectorPathOf } from '@/lib/canvas-engine/hit-test'
import { bounds } from '@/lib/canvas-engine/scene'

/** A fresh array of fresh points: the published path shares nothing with the engine. */
function copyPath(path: ReadonlyArray<Point> | null): Array<Point> | null {
  return path ? path.map((point) => ({ x: point.x, y: point.y })) : null
}

/** The shape a spec sees at `window.__canvasEngine`. */
export interface CanvasEngineTestHook {
  boardId: string
  /**
   * Elements in ascending z-order — the same order the renderer paints in.
   *
   * A connector carries its `connector` field like any other property, so a
   * spec reads its endpoints and routing straight off the element rather than
   * needing a second published collection.
   */
  elements: Array<CanvasElement>
  camera: Camera
  selectedIds: Array<string>
  /** Id of the element currently being typed into, or null. */
  editingElementId: string | null
  /**
   * The element that OWNS the hover, or null (canvas quick-create-handles,
   * Wave 6, step 18).
   *
   * Not "the element the pointer is over", which is what this used to say:
   * hover survives while the pointer travels within the creation handles'
   * reach of the element, so a handle shown on hover can actually be pressed
   * (`withinCreationHandleReach`). The pointer is frequently outside the
   * element whose id this reports.
   */
  hoveredId: string | null
  /**
   * The element currently showing creation handles, or null.
   *
   * Published SEPARATELY from `hoveredId` and `selectedIds` because it is
   * neither: the handles appear on a single selection OR on hover, and are
   * suppressed outright mid-edit, mid-marquee, mid-draw and mid-drag. A spec
   * that recomputed that rule from the other two fields would be asserting
   * its own copy of it rather than the renderer's.
   */
  creationHandleTargetId: string | null
  /**
   * The four creation-handle HIT rectangles, in canvas-relative screen pixels,
   * or null when no element is showing handles.
   *
   * Published so a spec clicks exactly what the renderer drew — the same
   * export-what-you-draw contract `creationHandleRects` exists for. A spec
   * that instead added its own offset to an element's edge would drift the
   * day a constant changed, and would fail as "the click did nothing" with no
   * hint as to why.
   */
  creationHandles: Record<CreationHandleDirection, ScreenRect> | null
  /**
   * The two endpoint grips of the single selected connector, in canvas-relative
   * screen pixels, or null when no connector is selected.
   *
   * Published for the same reason `creationHandles` is: a spec must press the
   * rectangles the renderer drew. Deriving an endpoint's screen position in the
   * spec would mean re-deriving the whole path — anchored ends sit on edge
   * midpoints, unanchored ones wherever the centre ray crosses, free ones at
   * their own point — which is three chances to drift from what was painted.
   */
  connectorEndpoints: Record<ConnectorEnd, ScreenRect> | null
  /**
   * The BEND grip of the single selected connector, in canvas-relative screen
   * pixels, or null when no `curved` connector is selected.
   *
   * Published for the same reason `connectorEndpoints` is, and it is even less
   * optional here: a curve's midpoint is not a point a spec can derive at all
   * without reimplementing the routing, the tension clamp and the curvature
   * arithmetic together — three chances to drift from what was painted, in a
   * place where drifting fails as "the drag did nothing".
   *
   * Null for `straight` and `elbow` even when one IS selected, matching the
   * renderer: those routings have no bow, so there is no grip to click and a
   * spec asserting otherwise would be asserting a bug.
   */
  connectorBend: ScreenRect | null
  /**
   * The WORLD-SPACE polyline the renderer drew for the single selected
   * connector, or null when none is selected.
   *
   * World, not screen, unlike every other geometry field here: the grips are
   * published so a spec can press them, and a press needs page pixels, but
   * this is published so a spec can measure the LINE'S SHAPE, and a shape
   * assertion has no business being scaled by the camera.
   *
   * It exists because a whole class of connector faults is invisible to the
   * grips. A curve that folded into a cusp — shooting backwards past its own
   * endpoint and curling round it — moved neither end and moved the bend grip
   * barely at all, so an endpoint-and-bend spec passed while the board drew a
   * loop. Re-deriving the path in the spec instead would break the
   * export-what-you-draw rule the other fields exist for, and here the whole
   * point is to assert on what the renderer actually painted.
   */
  connectorPath: Array<Point> | null
  /**
   * The WORLD-SPACE polyline the renderer draws for EVERY connector, keyed by
   * element id; null for a connector with no drawable path.
   *
   * Published so a spec can measure every line on the board at once, without
   * first clicking each one to select it. Resolved with `connectorPathOf`, the
   * same function the renderer uses.
   */
  connectorPaths: Record<string, Array<Point> | null>
  /**
   * What the connector being dragged RIGHT NOW would attach to, and the
   * normalised point on that element's border where it would land — or null
   * when releasing here would not attach to anything.
   *
   * Published because the highlight is the whole answer to "will this
   * connect?", and a spec can only assert it MID-GESTURE: by the time the
   * pointer is up, the highlight is gone and only its consequence remains.
   * Asserting the consequence alone passed happily while the drag itself was
   * silent, which is the fault this field exists to catch.
   *
   * Fed by both drags that make a connector — a connector END and a
   * creation-handle drag — because both answer the same question.
   */
  connectorAttach: {
    elementId: string
    attach: { x: number; y: number }
  } | null
  /**
   * The alignment guides being drawn RIGHT NOW, in WORLD space.
   *
   * Published for the same reason `connectorAttach` is: a guide exists only
   * mid-gesture, and by the time the pointer is up only its consequence — the
   * landed coordinate — survives. A spec that asserted the coordinate alone
   * would pass just as happily if the element snapped with no guide drawn at
   * all, which is half the feature missing.
   *
   * World rather than screen, matching `connectorPath` and for the same
   * reason: this is a measurement of what was drawn, not something a spec
   * needs to click.
   */
  alignmentGuides: Array<{
    axis: 'x' | 'y'
    position: number
    from: number
    to: number
  }>
  /**
   * Every table's cell rectangles in canvas-relative screen pixels, keyed by
   * element id, row-major.
   *
   * Published so a spec clicks the cell the renderer drew. Deriving a cell's
   * screen position in the spec would mean re-deriving every row height and
   * column width plus the camera — the same drift the other rect fields here
   * exist to prevent.
   */
  tableCellRects: Record<
    string,
    Array<{ rowId: string; colId: string; rect: ScreenRect }>
  >
  /**
   * The cells, row or column picked inside the selected table, or null. Cells
   * are listed row-major so a spec asserts the picked range without
   * re-deriving it from two corners.
   */
  tableSelection: {
    tableId: string
    kind: 'cells' | 'row' | 'col'
    cells: Array<{ rowId: string; colId: string }>
  } | null
  /** What the pointer is over on the selected table beyond its cells, or null. */
  tableAffordance: { tableId: string; kind: string } | null
  /** The grabbers the pointer reveals on the selected table; `over` is the one it is on. */
  tableGrips: {
    tableId: string
    rowId: string | null
    colId: string | null
    over: 'row' | 'col' | null
  } | null
  /** The table cell open for typing, or null. */
  editingCell: { tableId: string; rowId: string; colId: string } | null
  tool: CanvasTool
  readOnly: boolean
}

declare global {
  interface Window {
    __canvasEngine?: CanvasEngineTestHook
  }
}

interface UseCanvasTestHookArgs {
  boardId: string
  scene: Scene
  camera: Camera
  /**
   * The SAME object handed to `drawScene`, not a reassembled copy.
   *
   * `selectedIds` and `editingElementId` used to be separate arguments and are
   * now derived from this instead: they were a second copy of two fields this
   * object already carries, free to disagree with what the renderer actually
   * used. Taking the renderer's own input is also what lets the hook resolve
   * the creation-handle target through `creationHandleTarget` rather than
   * reimplementing its suppression rules.
   */
  selection: RenderSelection
  tool: CanvasTool
  readOnly: boolean
}

const EMPTY_TABLE: CanvasTable = {
  rows: [],
  cols: [],
  cells: {},
  headerRow: false,
}

export function useCanvasTestHook({
  boardId,
  scene,
  camera,
  selection,
  tool,
  readOnly,
}: UseCanvasTestHookArgs): void {
  useEffect(() => {
    // Both halves are compile-time constants in a production build, so this
    // early return folds to `if (true) return` and everything below it is
    // eliminated. Keep the condition inline — hoisting it into a module-level
    // `const ENABLED` makes the elimination depend on the minifier instead of
    // on the replacement.
    if (!import.meta.env.DEV && import.meta.env.VITE_E2E_HOOKS !== '1') return

    // Resolved with the renderer's OWN functions, inside the DEV gate, so a
    // production build pays nothing for it — and so what a spec clicks is by
    // construction what was drawn.
    const handleTarget = creationHandleTarget(scene, selection)
    // Only for a SINGLE selected connector — which is exactly when the
    // renderer draws them, and exactly when input will accept a press on one.
    const selectedOnly =
      selection.ids.size === 1
        ? (scene.byId.get([...selection.ids][0]) ?? null)
        : null
    const connectorPath = selectedOnly?.connector
      ? copyPath(connectorPathOf(scene, selectedOnly))
      : null
    const connectorGrips = selectedOnly?.connector
      ? connectorEndpointRects(camera, connectorPath)
      : null
    // Gated on `curved` HERE rather than left to the spec, so the published
    // state answers the same question the renderer and the press handler both
    // answer — a spec that saw a rect for a straight connector would be
    // clicking an affordance that was never drawn.
    const connectorBend =
      selectedOnly?.connector?.routing === 'curved'
        ? connectorBendRect(camera, connectorPath)
        : null

    const connectorPaths: CanvasEngineTestHook['connectorPaths'] = {}
    for (const element of scene.elements) {
      if (element.connector) {
        connectorPaths[element.id] = copyPath(connectorPathOf(scene, element))
      }
    }

    const pickedTable = selection.tableSelection ?? null
    const tableCellRects: CanvasEngineTestHook['tableCellRects'] = {}
    for (const element of scene.elements) {
      if (element.kind !== 'table') continue
      tableCellRects[element.id] = tableCellRectsOf(element).map((cell) => ({
        rowId: cell.rowId,
        colId: cell.colId,
        rect: worldRectToScreen(camera, cell.rect),
      }))
    }

    const published: CanvasEngineTestHook = {
      boardId,
      // A plain array copy, not the live scene: a spec that mutated it must
      // not be able to corrupt the board it is asserting on.
      elements: scene.elements.map((element) => ({ ...element })),
      camera: { ...camera },
      selectedIds: [...selection.ids],
      editingElementId: selection.editing?.elementId ?? null,
      hoveredId: selection.hoveredId ?? null,
      creationHandleTargetId: handleTarget?.id ?? null,
      creationHandles: handleTarget
        ? creationHandleRects(camera, bounds(handleTarget))
        : null,
      connectorEndpoints: connectorGrips,
      connectorBend,
      // Copied out, like `elements`: `connectorPathOf` shares its elbow paths
      // with the route cache, and a spec must not be able to corrupt them.
      connectorPath,
      connectorPaths,
      connectorAttach: selection.connectorAttach ?? null,
      // Copied out, like `elements`: the array on `selection` is the one the
      // renderer is holding, and a spec must not be able to mutate it.
      alignmentGuides: (selection.alignmentGuides ?? []).map((guide) => ({
        ...guide,
      })),
      tableCellRects,
      tableSelection: pickedTable
        ? {
            tableId: pickedTable.tableId,
            kind: pickedTable.kind,
            cells: selectionCells(
              scene.byId.get(pickedTable.tableId)?.table ?? EMPTY_TABLE,
              pickedTable,
            ),
          }
        : null,
      tableAffordance: selection.tableAffordance
        ? {
            tableId: selection.tableAffordance.tableId,
            kind: selection.tableAffordance.affordance.kind,
          }
        : null,
      tableGrips: selection.tableGrips
        ? {
            tableId: selection.tableGrips.tableId,
            rowId: selection.tableGrips.rowId,
            colId: selection.tableGrips.colId,
            over: selection.tableGrips.over?.kind ?? null,
          }
        : null,
      editingCell: selection.editing?.cell ?? null,
      tool,
      readOnly,
    }
    window.__canvasEngine = published

    return () => {
      // Only clear our own publication. Two boards never coexist today, but a
      // stale hook outliving its board would make a spec assert on a
      // different one and look like a data bug.
      if (window.__canvasEngine === published) delete window.__canvasEngine
    }
  }, [boardId, camera, readOnly, scene, selection, tool])
}
