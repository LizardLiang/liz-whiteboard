// src/lib/canvas-engine/render.ts
// The canvas engine's renderer (tactical plan Wave 1 step 4, deliberately
// moved to the head of Wave 3 by amendment A5).
//
// This is the one engine module that needs a `CanvasRenderingContext2D`,
// which is why it did not belong in Wave 1's browser-free batch. It still
// imports no React, touches no database, and never reaches for `window` or
// `document`: every browser-supplied value it needs — the context, the
// viewport size, the device pixel ratio, the theme — arrives as an argument.
// That is what lets it be unit-tested against a recording stub context.
//
// Two rules it exists to enforce:
//
//  1. EVERY coordinate conversion goes through `camera.ts`. This module
//     never writes `(x - camera.x) * zoom` by hand — W1 and W3 in this repo
//     were both a second, divergent transform at a call site.
//  2. Selection affordances are drawn in SCREEN space, after the camera
//     transform has been popped. A handle drawn in world space would be
//     8 world units, i.e. 0.8 screen px at 0.1x zoom and 16 at 2x — invisible
//     when zoomed out and clumsy when zoomed in.

import { visibleWorldRect, worldToScreen } from './camera'
import {
  DEFAULT_ELEMENT_STYLE,
  bounds,
  effectiveCornerRadius,
  effectiveRole,
  endpointElementId,
  isCanvasShapeKind,
} from './scene'
import {
  arrowHead,
  attachPoint,
  bendMidpoint,
  clipToOutline,
  connectorBounds,
  curveEndDirection,
} from './connector-geometry'
import { connectorCurveOf, connectorPathOf, connectorTailOf } from './hit-test'
import { pointAlongPath } from './flow-path'
import { QUICK_CREATE_DIRECTIONS } from './quick-create'
import { normalizeRuns, resolveRuns } from './text-runs'
import {
  DEFAULT_TEXT_STYLE,
  layoutText,
  pointFromCaret,
  selectionRects,
} from './text-layout'
import { CanvasRenderTarget, canvasFont } from './render-target'
import { textCachesFor } from './text-cache'
import {
  CARD,
  CARD_EDGE_WIDTH,
  CARD_ROLE_LABELS,
  CARD_TOP_ROW,
  TABLE_TOKENS,
  cardAccent,
  cardConnectorPaint,
  cardLookOf,
  cardRampLine,
  cardShapePaint,
  cardSlateLine,
  cardTextStyle,
  cardTopRowHeight,
  isCard,
  isCardShape,
  tableCellBackdrop,
  tableCellTextStyle,
  tableFillPaint,
  tableGridColor,
} from './card-style'
import { LEGACY_STROKES, presetRamp } from './colour-ramps'
import {
  TABLE_PLUS_PX,
  affordanceBorderAt,
  cellKey,
  cellTextElement,
  lookupCell,
  selectionCells,
  tableAppendRect,
  tableCellRects,
  tablePlusRect,
} from './table'
import type { TextCaches } from './text-cache'
import type {
  TableAffordance,
  TableGrip,
  TableHoverGrips,
  TableSelection,
} from './table'
import type {
  CanvasTheme,
  CardLook,
  CardRoleLabels,
  DiagramStyle,
} from './card-style'
import type { AlignmentGuide } from './alignment'
import type { CanvasAssetAccess } from '@/lib/canvas-asset/url'
import type { Camera, Point } from './camera'
import type { QuickCreateDirection } from './quick-create'
import type { WorldRect } from './hit-test'
import type {
  CanvasElement,
  CanvasElementStyle,
  ConnectorAttach,
  Scene,
} from './scene'
import type { TextLayout, TextMeasurer } from './text-layout'
import type {
  CanvasFontSpec,
  PersistentRenderTarget,
  RenderPaint,
  RenderPathCommand,
} from './render-target'
import { canvasAssetUrl } from '@/lib/canvas-asset/url'

export { FONT_FAMILY, canvasFont } from './render-target'

/**
 * The drawing surface's size in CSS pixels plus the display's device pixel
 * ratio.
 *
 * `devicePixelRatio` is a parameter rather than a `window` read on purpose:
 * this module has no globals, and a caller rendering to an offscreen canvas
 * (thumbnail, export) wants to choose its own ratio.
 */
export interface Viewport {
  width: number
  height: number
  devicePixelRatio: number
}

export type {
  CanvasTheme,
  CardLook,
  CardRoleLabels,
  DiagramStyle,
} from './card-style'

/** The eight resize grips around a single selected element. */
export type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

export const RESIZE_HANDLES: ReadonlyArray<ResizeHandle> = [
  'nw',
  'n',
  'ne',
  'e',
  'se',
  's',
  'sw',
  'w',
]

/** The four corner grips: all an image shows, since its aspect ratio is locked. */
export const CORNER_HANDLES: ReadonlyArray<ResizeHandle> = [
  'nw',
  'ne',
  'se',
  'sw',
]

/**
 * The grips an element shows and answers to. An image resizes from its
 * corners only, so an edge grip would promise a stretch it cannot do. The
 * drawing and the hit-test both read this, so they cannot disagree.
 */
export function resizeHandlesOf(
  element: Pick<CanvasElement, 'kind'>,
): ReadonlyArray<ResizeHandle> {
  return element.kind === 'image' ? CORNER_HANDLES : RESIZE_HANDLES
}

/** A rectangle in SCREEN space (viewport-relative CSS pixels). */
export interface ScreenRect {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Everything the renderer needs to know that is not part of the persisted
 * scene: what is selected, what marquee is in flight, what is being typed
 * into.
 */
export interface RenderSelection {
  /** Ids of the currently selected elements. */
  ids: ReadonlySet<string>
  /** In-flight marquee rectangle in WORLD space, or null. */
  marquee?: WorldRect | null
  /** The element being typed into, and where its caret sits. */
  editing?: {
    elementId: string
    caret: number
    /** Other end of the selected range; equal to `caret` when nothing is selected. */
    anchor?: number
    caretVisible: boolean
    /** Set while a table cell is open: the table and cell the virtual element stands for. */
    cell?: { tableId: string; rowId: string; colId: string } | null
  } | null
  /** The cells, row or column picked inside a selected table, or null. */
  tableSelection?: TableSelection | null
  /** What the pointer is over on the selected table beyond its cells: a "+" button, an append bar or an inner border. */
  tableAffordance?: { tableId: string; affordance: TableAffordance } | null
  /** The row and column grabbers the pointer reveals on the selected table (hidden otherwise), and the one it is over. */
  tableGrips?: ({ tableId: string } & TableHoverGrips) | null
  /**
   * A not-yet-committed element being drawn (the rubber-band preview for the
   * rectangle tool). Drawn like a real element but never in the scene.
   */
  draft?: CanvasElement | null
  /**
   * The element the pointer is currently over, or null.
   *
   * Purely an affordance input: it decides where the four creation handles
   * are drawn when nothing is selected (canvas quick-create-handles tactical
   * plan, decision B1 — handles show on selection OR hover). Nothing about
   * the scene changes because of it.
   */
  hoveredId?: string | null
  /**
   * An in-flight drag from a creation handle: which element it started on,
   * and where the pointer is now in WORLD space.
   *
   * Drawn as a dashed rubber band and committed by nothing — the same
   * never-in-the-scene contract `draft` already has.
   */
  quickCreate?: { fromId: string; toWorld: Point } | null
  /**
   * While a connector END is being dragged: the element it would attach to if
   * released now, and exactly where on that element's border.
   *
   * Null while the pointer is over empty board — which is itself the signal
   * that releasing there DETACHES. Without this the drag gives no answer to
   * "will this connect?" until after the mouse is already up.
   */
  connectorAttach?: { elementId: string; attach: ConnectorAttach } | null
  /**
   * A transient highlight pulse after a canvas undo/redo (board-undo
   * tactical plan, Wave 4, step 12 — "Canvas Undo Reports What It Did").
   *
   * `intensity` is 1 at the moment the pulse starts, decaying to 0. TIME
   * lives entirely in the caller (`use-canvas-highlight.ts`, a React hook):
   * this module has no timers and no `Date.now()` of its own — it only
   * draws whatever intensity it is handed for the current frame, the same
   * browser-free contract every other `RenderSelection`/`DrawOptions` field
   * already follows.
   */
  highlight?: { elementId: string; intensity: number } | null
  /**
   * The alignment guides for the drag or resize in flight, in WORLD space.
   *
   * Empty or absent whenever nothing is aligned, which is most frames. Like
   * `marquee` and `quickCreate` these are pure chrome: they are computed per
   * frame by `use-canvas-input.ts`, never stored on a `CanvasElement` and
   * never broadcast, so a collaborator sees the element land aligned without
   * ever seeing the line that got it there.
   */
  alignmentGuides?: ReadonlyArray<AlignmentGuide> | null
  /**
   * The flow through the hovered or selected element, under the `card` style.
   *
   * `elements` and `connectors` are the path (empty when nothing is
   * hovered); anything outside a non-empty path fades. `dotPhase` is where the
   * flow dots sit along their connectors, 0..1, or null for no dots. TIME
   * lives in the caller (`use-flow-animation.ts`): this module is handed the
   * phase for the frame and draws it. Ignored by `classic`.
   */
  flow?: FlowRender | null
}

/** The flow state one frame is drawn with. */
export interface FlowRender {
  elements: ReadonlySet<string>
  connectors: ReadonlySet<string>
  dotPhase: number | null
  /** Dots on every connector, not only the path. Set from the board setting. */
  dotsAlways?: boolean
}

export interface DrawOptions {
  theme?: CanvasTheme
  /** Defaults to `classic`, the pre-card render. */
  diagramStyle?: DiagramStyle
  /** Board setting: dots on the path only, or on every connector. */
  flowDots?: 'path' | 'always'
  /** Translated card role names; English when absent. */
  roleLabels?: CardRoleLabels
  /**
   * Skip elements that cannot reach the viewport. On by default; the
   * server-render path (framed screenshots) turns it off so it always paints
   * the whole scene.
   */
  cull?: boolean
  /**
   * How this viewer reads uploaded images: a share or render token, or null
   * for a signed-in session.
   */
  assetAccess?: CanvasAssetAccess
}

/** Opacity of everything outside a lit flow path. */
export const FLOW_FADE = 0.35
/** Stroke width of a connector on the lit path, in world units. */
export const FLOW_LINE_WIDTH = 3.5
/** Radius of a flow dot, in world units. */
export const FLOW_DOT_RADIUS = 4

/** Inset between an element's bounds and its text, in WORLD units. */
export const TEXT_PADDING = 8

/** Resize-grip edge length, in SCREEN pixels — constant at every zoom. */
export const HANDLE_SIZE = 8

/**
 * Table level of detail: a table cell's text is skipped when its largest font
 * would draw under this many SCREEN pixels tall (`fontSize * zoom`). Grid
 * lines and cell fills still draw.
 *
 * A judgment, not a measured value: glyphs under about 4 px render as noise,
 * and laying them out costs time on a big table zoomed far out. At the
 * default 14 px this hides text below zoom ~0.29. The value is fixed by the
 * spec requirement "Table Text Hidden When Too Small" (4 screen pixels).
 */
export const TABLE_TEXT_MIN_SCREEN_PX = 4

/**
 * The four sides a creation handle sits on.
 *
 * An ALIAS of `quick-create.ts`'s `QuickCreateDirection`, not a second
 * declaration of the same four strings: the direction a handle was grabbed
 * on is handed straight to `quickCreatePlacement`, so the two must agree, and
 * two independent unions agree only until one of them changes. Same
 * export-what-you-draw reasoning as `creationHandleRects` below, applied to
 * the vocabulary rather than the geometry.
 */
export type CreationHandleDirection = QuickCreateDirection

export const CREATION_HANDLE_DIRECTIONS: ReadonlyArray<CreationHandleDirection> =
  QUICK_CREATE_DIRECTIONS

/**
 * How far OUTSIDE each edge midpoint a creation handle's centre sits, in
 * screen pixels.
 *
 * This number exists to keep the creation handles clear of the `n`/`e`/`s`/
 * `w` resize grips, which sit exactly ON those midpoints. It must stay larger
 * than `HANDLE_SIZE / 2 + CREATION_HANDLE_HIT / 2` or the two hit rectangles
 * overlap and one gesture starts stealing the other's presses — a bug with no
 * visual symptom at all, since both affordances still look right.
 * `render.test.ts` asserts the separation rather than trusting this comment.
 */
export const CREATION_HANDLE_OFFSET = 22

/** Drawn diameter of a creation handle, in SCREEN pixels. */
export const CREATION_HANDLE_SIZE = 10

/**
 * Grabbable edge length of a creation handle, in SCREEN pixels.
 *
 * Deliberately much larger than the drawn size: 10px is the right visual
 * weight next to an 8px resize grip, and 10px is an unusable touch target.
 * `creationHandleRects` returns the HIT rect, because that is what input must
 * test — the drawn circle is decoration around it.
 */
export const CREATION_HANDLE_HIT = 28

/**
 * How far a creation handle REACHES from its element's edge, in screen px —
 * the outer edge of the furthest grab rectangle.
 *
 * Derived, never restated, because a second copy of this number is how the
 * region below and the rectangles above start describing different places.
 */
export const CREATION_HANDLE_REACH =
  CREATION_HANDLE_OFFSET + CREATION_HANDLE_HIT / 2

/**
 * Is a screen point close enough to this element to KEEP its creation handles
 * showing?
 *
 * The distinction that matters: `creationHandleRects` is what GRABS a handle,
 * this is what keeps the handles up long enough to reach one. They were the
 * same test until now, and that was the bug — a handle's grab rect spans
 * `CREATION_HANDLE_REACH` out from an edge but only `CREATION_HANDLE_HIT / 2`
 * ALONG it, so the pointer leaving a hovered element had to cross a dead ring
 * (nothing owns the first `CREATION_HANDLE_OFFSET - CREATION_HANDLE_HIT / 2`
 * pixels) down a corridor aimed at one edge midpoint. Every other approach —
 * diagonal, near a corner, anywhere off-centre along an edge — dropped the
 * hover deterministically, and once dropped it could not come back without
 * re-entering the element. A hover-shown handle was effectively unclickable.
 *
 * The region is the element's bounds inflated by the handles' own reach, so
 * it covers every handle and every gap between them with one predicate and no
 * corridor to aim down. In SCREEN space, like the constants it is built from:
 * the handles are a fixed on-screen size at every zoom, so the region that
 * keeps them up has to be too.
 */
export function withinCreationHandleReach(
  camera: Camera,
  rect: WorldRect,
  screen: Point,
): boolean {
  const r = worldRectToScreen(camera, rect)
  return (
    screen.x >= r.x - CREATION_HANDLE_REACH &&
    screen.x <= r.x + r.width + CREATION_HANDLE_REACH &&
    screen.y >= r.y - CREATION_HANDLE_REACH &&
    screen.y <= r.y + r.height + CREATION_HANDLE_REACH
  )
}

/** Which END of a connector a grip belongs to. */
export type ConnectorEnd = 'source' | 'target'

export const CONNECTOR_ENDS: ReadonlyArray<ConnectorEnd> = ['source', 'target']

/** Drawn diameter of a connector endpoint grip, in SCREEN pixels. */
export const CONNECTOR_ENDPOINT_SIZE = 10

/**
 * Grabbable edge length of a connector endpoint grip, in SCREEN pixels.
 *
 * Larger than the drawn circle for the same reason a creation handle's is: 10px
 * is the right visual weight on a 2px line and an unusable touch target.
 */
export const CONNECTOR_ENDPOINT_HIT = 24

/** Outline weight on the element a dragged end would attach to, in SCREEN px. */
export const ATTACH_CANDIDATE_WIDTH = 3

/**
 * How far outside the candidate's own outline its highlight is drawn, in
 * SCREEN px — enough that the ring sits clear of the shape's own stroke
 * instead of being painted over it and read as a thicker border.
 */
export const ATTACH_CANDIDATE_INSET = 3

/**
 * Opacity of the tint filling the candidate.
 *
 * The ring alone is what this used to be, and a ring is easy to miss on a
 * busy board mid-drag — the eye is following the line, not the shape. Tinting
 * the whole target makes "this one" readable in peripheral vision, which is
 * where it actually has to be read. Low enough that the shape's own fill and
 * its text stay legible underneath.
 */
export const ATTACH_CANDIDATE_WASH = 0.18

/** Diameter of the dot marking exactly where on the border it would land. */
export const ATTACH_SPOT_SIZE = 9

/** Rim weight on that dot, so it stays visible against the ring behind it. */
const ATTACH_SPOT_RIM_WIDTH = 2

/**
 * The two endpoint hit rectangles for a connector's drawn path, in SCREEN
 * space, or null when there is no path to grab.
 *
 * Takes the PATH rather than the connector, because the ends of the drawn line
 * are the only meaningful place to grab: an anchored end sits on an edge
 * midpoint, an unanchored one wherever the centre ray crosses the border, and
 * a free one at its own point. Deriving that here a second time is exactly the
 * drift this convention exists to prevent — `input` must test the rectangles
 * this function produced, and this function must describe the line that was
 * actually stroked.
 */
export function connectorEndpointRects(
  camera: Camera,
  path: ReadonlyArray<Point> | null | undefined,
): Record<ConnectorEnd, ScreenRect> | null {
  if (!path || path.length < 2) return null
  const half = CONNECTOR_ENDPOINT_HIT / 2
  const rectAt = (world: Point): ScreenRect => {
    const screen = worldToScreen(camera, world)
    return {
      x: screen.x - half,
      y: screen.y - half,
      width: CONNECTOR_ENDPOINT_HIT,
      height: CONNECTOR_ENDPOINT_HIT,
    }
  }
  return { source: rectAt(path[0]), target: rectAt(path[path.length - 1]) }
}

/** Drawn width of the diamond-shaped bend grip, corner to corner, in SCREEN px. */
export const CONNECTOR_BEND_SIZE = 11

/**
 * Grabbable edge length of the bend grip, in SCREEN pixels.
 *
 * SMALLER than `CONNECTOR_ENDPOINT_HIT`, and that is the whole reason it is a
 * separate constant. On a short connector the bend grip and the two endpoint
 * grips crowd together, and the ends are the more precise target — a
 * mis-grabbed end is a visibly wrong attachment, a mis-grabbed bend is merely
 * a curve the user did not ask for. Input tests the ends FIRST for the same
 * reason; the smaller rect is the belt to that braces.
 */
export const CONNECTOR_BEND_HIT = 20

/**
 * The bend hit rectangle for a connector's drawn path, in SCREEN space, or
 * null when there is no path to grab.
 *
 * Mirrors `connectorEndpointRects` in every respect that matters: it takes the
 * PATH that was actually stroked, it is exported so `use-canvas-input` tests
 * the rectangle this function produced rather than a second derivation of
 * "where the middle of the line is", and it is the only place the bend grip's
 * screen geometry exists. A curve's middle is not a point either side can
 * compute independently — it depends on the routing, the tension clamp and the
 * curvature all at once — so two derivations here would drift immediately.
 *
 * Note this says nothing about ROUTING. The caller decides whether a bend grip
 * belongs on screen at all (only `curved` has a bow to drag); this function
 * only answers where it would go.
 */
export function connectorBendRect(
  camera: Camera,
  path: ReadonlyArray<Point> | null | undefined,
): ScreenRect | null {
  const world = bendMidpoint(path)
  if (!world) return null
  const screen = worldToScreen(camera, world)
  const half = CONNECTOR_BEND_HIT / 2
  return {
    x: screen.x - half,
    y: screen.y - half,
    width: CONNECTOR_BEND_HIT,
    height: CONNECTOR_BEND_HIT,
  }
}

/**
 * The four creation-handle hit rectangles for a world rect, in SCREEN space.
 *
 * Exported for exactly the reason `handleRects` is: `use-canvas-input` must
 * hit-test the same rectangles that were drawn. Two implementations of "where
 * is the right-hand creation handle" would drift the moment either changed,
 * and the symptom — a marker that does not respond where it looks — is the
 * same class of bug as W1/W3.
 */
export function creationHandleRects(
  camera: Camera,
  rect: WorldRect,
): Record<CreationHandleDirection, ScreenRect> {
  const r = worldRectToScreen(camera, rect)
  const midX = r.x + r.width / 2
  const midY = r.y + r.height / 2
  const centres: Record<CreationHandleDirection, [number, number]> = {
    top: [midX, r.y - CREATION_HANDLE_OFFSET],
    right: [r.x + r.width + CREATION_HANDLE_OFFSET, midY],
    bottom: [midX, r.y + r.height + CREATION_HANDLE_OFFSET],
    left: [r.x - CREATION_HANDLE_OFFSET, midY],
  }
  const half = CREATION_HANDLE_HIT / 2
  const out = {} as Record<CreationHandleDirection, ScreenRect>
  for (const direction of CREATION_HANDLE_DIRECTIONS) {
    const [cx, cy] = centres[direction]
    out[direction] = {
      x: cx - half,
      y: cy - half,
      width: CREATION_HANDLE_HIT,
      height: CREATION_HANDLE_HIT,
    }
  }
  return out
}

/**
 * Which element should be showing creation handles, or null.
 *
 * Exported so input resolves the target the SAME way the renderer did —
 * handles drawn on one element and hit-tested against another is the
 * drift this whole export-what-you-draw convention exists to prevent.
 *
 * The suppression rules, all of which are "a gesture already owns the
 * pointer": mid-text-edit, mid-marquee, mid-draw, and mid-quick-create-drag.
 * Read-only needs no rule here because a read-only board can neither select
 * nor hover — `use-canvas-input` sends every press straight to pan — so both
 * inputs below are always empty.
 */
export function creationHandleTarget(
  scene: Scene,
  selection: RenderSelection,
): CanvasElement | null {
  if (selection.editing || selection.marquee || selection.draft) return null
  if (selection.quickCreate) return null

  const selected = [...selection.ids]
  const id =
    selected.length === 1
      ? selected[0]
      : selected.length === 0
        ? (selection.hoveredId ?? null)
        : null
  if (!id) return null

  const element = scene.byId.get(id) ?? null
  // A connector has no meaningful "same shape one gap to the right", and its
  // own bounds are a placeholder, so handles around it would sit at the
  // origin. Excluded outright.
  if (!element || element.connector) return null
  // A table has no "same shape one gap to the right" either: its copies would
  // be whole new grids, not a next step in a flow.
  if (element.kind === 'table') return null
  // Nor does a picture: its copies would be new uploads of the same bytes.
  if (element.kind === 'image') return null
  return element
}

/**
 * The font stack. Fixed rather than themed: `ctx.measureText` and
 * `ctx.fillText` must agree exactly, and the only way to guarantee that is
 * for the measurer and the renderer to build the font string from the same
 * function.
 */
/**
 * A `TextMeasurer` bound to a context and a font size.
 *
 * The font is re-applied on every call rather than once at construction:
 * `drawScene` changes `ctx.font` between elements, so a measurer that set it
 * only once would silently measure at whatever size the previous element
 * used — a wrapping bug with no visible cause.
 */
export function measurerFor(
  ctx: CanvasRenderingContext2D,
  spec: CanvasFontSpec,
): TextMeasurer {
  const font = canvasFont(spec)
  const caches = textCachesFor(ctx)
  return (text: string, override?: CanvasFontSpec) => {
    const applied = override ? canvasFont(override) : font
    return caches.width(applied, text, () => {
      ctx.font = applied
      return ctx.measureText(text).width
    })
  }
}

/**
 * The font an element's label is measured and drawn with. The one derivation
 * every measurer call site uses, so a style key that changes glyph widths
 * reaches layout, drawing, the caret and export together.
 */
export function fontSpecOf(style: CanvasElementStyle): CanvasFontSpec {
  return {
    fontSize: style.fontSize,
    fontWeight: style.fontWeight,
    fontStyle: style.fontStyle,
  }
}

/**
 * Chrome colours. These are UI, not data: they are chosen by the theme, and
 * they are the reason `drawScene` takes a theme at all.
 */
const CHROME = {
  light: {
    accent: '#3b82f6',
    handleFill: '#ffffff',
    marqueeFill: 'rgba(59, 130, 246, 0.10)',
    textSelection: 'rgba(59, 130, 246, 0.30)',
    text: '#0f172a',
    gripFill: '#64748b',
    gripGlyph: '#ffffff',
    gripTint: 'rgba(59, 130, 246, 0.14)',
  },
  dark: {
    accent: '#60a5fa',
    handleFill: '#0f172a',
    marqueeFill: 'rgba(96, 165, 250, 0.16)',
    textSelection: 'rgba(96, 165, 250, 0.40)',
    text: '#f8fafc',
    gripFill: '#94a3b8',
    gripGlyph: '#0f172a',
    gripTint: 'rgba(96, 165, 250, 0.22)',
  },
} as const

/**
 * The colour an element's text is actually drawn in.
 *
 * A stored colour is data and is honoured verbatim — with ONE exception: the
 * engine default (`DEFAULT_ELEMENT_STYLE.color`, slate-900) is unreadable on
 * the dark theme's near-black background, and milestone 1 ships no colour
 * picker, so every element carries that default and nothing else. Resolving
 * it per theme is the same intent as `DEFAULT_SHAPE_STYLE.textColor: 'auto'`
 * on the ER board. When a colour picker exists, a user-chosen colour will
 * differ from the default and pass through untouched.
 */
export function resolveTextColor(
  style: CanvasElementStyle,
  theme: CanvasTheme,
): string {
  return resolveColor(style.color, theme)
}

/** `resolveTextColor` for a bare colour, so a run's colour resolves the same way. */
function resolveColor(color: string, theme: CanvasTheme): string {
  return color === DEFAULT_ELEMENT_STYLE.color ? CHROME[theme].text : color
}

/**
 * Size the backing store to `cssSize * devicePixelRatio`.
 *
 * Omitting this is the classic blurry-canvas bug: the browser scales a
 * 1-device-pixel-per-CSS-pixel bitmap up to a 2x display and every stroke
 * turns to mush. Returns whether the backing store actually changed, because
 * assigning `canvas.width` RESETS the whole context state (transform, styles,
 * clip) — so callers must not do it on every frame, and this function does
 * not.
 */
export function syncBackingStore(
  ctx: CanvasRenderingContext2D,
  viewport: Viewport,
): boolean {
  const ratio = viewport.devicePixelRatio > 0 ? viewport.devicePixelRatio : 1
  const width = Math.max(1, Math.round(viewport.width * ratio))
  const height = Math.max(1, Math.round(viewport.height * ratio))
  let changed = false
  if (ctx.canvas.width !== width) {
    ctx.canvas.width = width
    changed = true
  }
  if (ctx.canvas.height !== height) {
    ctx.canvas.height = height
    changed = true
  }
  return changed
}

/** A world rect's position and size on screen, via the canonical transform. */
export function worldRectToScreen(camera: Camera, rect: WorldRect): ScreenRect {
  const topLeft = worldToScreen(camera, { x: rect.x, y: rect.y })
  return {
    x: topLeft.x,
    y: topLeft.y,
    width: rect.width * camera.zoom,
    height: rect.height * camera.zoom,
  }
}

/**
 * The eight resize grips for a world rect, in SCREEN space.
 *
 * Exported so `use-canvas-input` hit-tests exactly the rectangles that were
 * drawn. Two implementations of "where is the north-west handle" would drift
 * the moment either changes, and the symptom — a grip that does not grab
 * where it looks — is the same class of bug as W1/W3.
 */
export function handleRects(
  camera: Camera,
  rect: WorldRect,
): Record<ResizeHandle, ScreenRect> {
  const r = worldRectToScreen(camera, rect)
  const midX = r.x + r.width / 2
  const midY = r.y + r.height / 2
  const right = r.x + r.width
  const bottom = r.y + r.height
  const centres: Record<ResizeHandle, [number, number]> = {
    nw: [r.x, r.y],
    n: [midX, r.y],
    ne: [right, r.y],
    e: [right, midY],
    se: [right, bottom],
    s: [midX, bottom],
    sw: [r.x, bottom],
    w: [r.x, midY],
  }
  const half = HANDLE_SIZE / 2
  const out = {} as Record<ResizeHandle, ScreenRect>
  for (const handle of RESIZE_HANDLES) {
    const [cx, cy] = centres[handle]
    out[handle] = {
      x: cx - half,
      y: cy - half,
      width: HANDLE_SIZE,
      height: HANDLE_SIZE,
    }
  }
  return out
}

/**
 * The rectangle an element's text may occupy, in WORLD units, before
 * `TEXT_PADDING` is applied: the shape's inscribed text box. A diamond and an
 * apex-up triangle only have room for a half-width, half-height box (centred
 * for the diamond, in the lower half for the triangle); every other kind uses
 * its whole bounding box.
 */
function textBox(element: CanvasElement): {
  x: number
  y: number
  width: number
  height: number
} {
  const { x, y, width, height } = element
  if (element.kind === 'diamond') {
    return {
      x: x + width / 4,
      y: y + height / 4,
      width: width / 2,
      height: height / 2,
    }
  }
  if (element.kind === 'triangle') {
    return {
      x: x + width / 4,
      y: y + height / 2,
      width: width / 2,
      height: height / 2,
    }
  }
  return { x, y, width, height }
}

/**
 * Where an element's text block starts and how wide it may run, in WORLD
 * units.
 *
 * One definition shared by drawing, caret placement and click-to-caret. If
 * the renderer inset by 8 and the input hook inset by 0, every click would
 * land one character early.
 */
export function textFrame(
  element: CanvasElement,
  look?: CardLook,
): {
  x: number
  y: number
  maxWidth: number
} {
  const box = textBox(element)
  return {
    x: box.x + TEXT_PADDING,
    y: box.y + TEXT_PADDING + cardTopRowHeight(element, look),
    maxWidth: Math.max(0, box.width - TEXT_PADDING * 2),
  }
}

/** Opacity of a done todo line, box and text. */
const DONE_TODO_ALPHA = 0.5

/** A todo checkbox at world `(x, y)`, with a tick inside when done. */
function drawTodoBox(
  target: PersistentRenderTarget,
  x: number,
  y: number,
  side: number,
  done: boolean,
  color: string,
): void {
  const strokeWidth = Math.max(1, side / 9)
  target.rect(x, y, side, side, side * 0.18, { stroke: color, strokeWidth })
  if (!done) return
  target.beginPath()
  target.moveTo(x + side * 0.22, y + side * 0.54)
  target.lineTo(x + side * 0.43, y + side * 0.74)
  target.lineTo(x + side * 0.8, y + side * 0.28)
  target.paintPath({
    stroke: color,
    strokeWidth: Math.max(1.5, side / 7),
    lineJoin: 'round',
    lineCap: 'round',
  })
}

/** Lay out an element's text with the element's own font size and alignment. */
export function layoutElementText(
  element: CanvasElement,
  measure: TextMeasurer,
  look?: CardLook,
  caches?: TextCaches,
): TextLayout {
  const frame = textFrame(element, look)
  const text = element.text ?? ''
  // Under `card` the label carries a base style (bold title, muted body) as
  // runs, so the layout measures the same weights the draw paints.
  const style = isCard(look) ? cardTextStyle(element, look) : element.style
  // Runs only change the layout when some survive clamping to the text; a
  // label without them takes the single-font path untouched.
  const hasRuns = normalizeRuns(style.textRuns, text.length).length > 0
  const segments = hasRuns ? resolveRuns(text, style) : undefined
  const build = () =>
    layoutText(
      text,
      {
        ...DEFAULT_TEXT_STYLE,
        fontSize: element.style.fontSize,
        align: element.style.textAlign,
      },
      frame.maxWidth,
      measure,
      segments,
    )
  if (!caches) return build()
  // Every input the layout reads. `measure` reads the element's weight and
  // style too (see `drawElementText`), so they are part of the key.
  const key = [
    element.style.fontSize,
    element.style.fontWeight,
    element.style.fontStyle,
    element.style.textAlign,
    frame.maxWidth,
    segments ? caches.idOf(segments) : 0,
    text,
  ].join('|')
  return caches.layout(key, build)
}

/**
 * The text index of the todo marker whose checkbox contains a world point, or
 * null. The box is padded by `pad` world units so it stays clickable at small
 * zoom. Reads the same layout, frame and vertical origin the draw does, so the
 * hit target and the drawn box cannot drift apart.
 */
export function todoBoxAt(
  element: CanvasElement,
  point: Point,
  measure: TextMeasurer,
  pad = 0,
  look?: CardLook,
): number | null {
  if ((element.text ?? '').length === 0) return null
  const layout = layoutElementText(element, measure, look)
  const frame = textFrame(element, look)
  const originY = textOriginY(element, layout, look)
  for (const line of layout.lines) {
    const box = line.todo?.box
    if (!box) continue
    const left = frame.x + box.x - pad
    const top = originY + box.y - pad
    if (
      point.x >= left &&
      point.x <= left + box.width + pad * 2 &&
      point.y >= top &&
      point.y <= top + box.height + pad * 2
    ) {
      return line.start
    }
  }
  return null
}

/**
 * The element height that exactly fits its laid-out text, padding included.
 * A `text` element grows to this after a style change (never shrinks).
 */
export function fittedTextHeight(
  element: CanvasElement,
  measure: TextMeasurer,
  look?: CardLook,
): number {
  return (
    layoutElementText(element, measure, look).height +
    TEXT_PADDING * 2 +
    cardTopRowHeight(element, look)
  )
}

/**
 * Where an element's text block STARTS vertically, in WORLD units.
 *
 * The counterpart to `textFrame` for the one offset that cannot be computed
 * alongside it: vertical alignment needs the laid-out height, and the layout
 * needs `textFrame`'s `maxWidth` first. So the frame answers "where does the
 * text begin and how wide may it run", and this answers "and how far down",
 * once there is a layout to measure.
 *
 * The SAME rule `textFrame` states applies here and matters more, because
 * there are four call sites rather than three: drawing, the caret, click-to-
 * caret and the IME anchor must all use this. A renderer that centred and an
 * input hook that did not would put the caret on a different line from the
 * glyphs.
 *
 * Extra space is clamped at zero, so a block TALLER than its box always starts
 * at the top whatever the alignment says — the same unclipped overflow the top
 * of the box has always shown, rather than text creeping up out of the shape.
 */
export function textOriginY(
  element: CanvasElement,
  layout: TextLayout,
  look?: CardLook,
): number {
  const topRow = cardTopRowHeight(element, look)
  const box = textBox(element)
  const available = Math.max(0, box.height - TEXT_PADDING * 2 - topRow)
  const slack = Math.max(0, available - layout.height)
  const align = element.style.verticalAlign
  const offset = align === 'middle' ? slack / 2 : align === 'bottom' ? slack : 0
  return box.y + TEXT_PADDING + topRow + offset
}

/**
 * Trace one shape kind's outline into the current path, in WORLD space.
 *
 * The counterpart of `hit-test.ts`'s per-kind containment, and the two must
 * describe the SAME region: a triangle traced apex-up here and hit-tested
 * apex-down there would look right and be unclickable. Each shape is
 * INSCRIBED in the element's rect — the rect is the resize box and the text
 * frame for every kind, and only the outline inside it differs.
 *
 * `rectangle` appears here ONLY when it has a corner radius. A square one is
 * drawn with `fillRect`/`strokeRect` in `drawShape` below, because those are
 * the calls the renderer has always made for it and the recording-stub tests
 * assert on them by name; a rounded one has no rect-call equivalent and has
 * to be traced.
 */
function shapePath(element: CanvasElement): Array<RenderPathCommand> {
  const { x, y, width, height } = element
  const cx = x + width / 2
  const cy = y + height / 2
  switch (element.kind) {
    case 'diamond':
      return [
        { kind: 'move', point: { x: cx, y } },
        { kind: 'line', point: { x: x + width, y: cy } },
        { kind: 'line', point: { x: cx, y: y + height } },
        { kind: 'line', point: { x, y: cy } },
        { kind: 'close' },
      ]
    case 'triangle':
      return [
        { kind: 'move', point: { x: cx, y } },
        { kind: 'line', point: { x: x + width, y: y + height } },
        { kind: 'line', point: { x, y: y + height } },
        { kind: 'close' },
      ]
    default:
      return []
  }
}

function traceCanvasPath(
  ctx: CanvasRenderingContext2D,
  commands: ReadonlyArray<RenderPathCommand>,
): void {
  ctx.beginPath()
  for (const command of commands) {
    if (command.kind === 'move') ctx.moveTo(command.point.x, command.point.y)
    else if (command.kind === 'line')
      ctx.lineTo(command.point.x, command.point.y)
    else if (command.kind === 'cubic')
      ctx.bezierCurveTo(
        command.c0.x,
        command.c0.y,
        command.c1.x,
        command.c1.y,
        command.to.x,
        command.to.y,
      )
    else ctx.closePath()
  }
}

/**
 * Fill and stroke one shape element, honouring its style.
 *
 * `fill: 'none'` and `strokeWidth: 0` are both real, reachable styles — an
 * outline-only shape and a fill-only shape — so each half is guarded
 * independently rather than assumed.
 */
const shapePaintCache = new WeakMap<CanvasElementStyle, RenderPaint>()
const connectorPaintCache = new WeakMap<
  CanvasElementStyle,
  { line: RenderPaint; arrow: RenderPaint }
>()

function shapePaint(style: CanvasElementStyle): RenderPaint {
  const cached = shapePaintCache.get(style)
  if (cached) return cached
  const paint: RenderPaint = {
    ...(style.fill !== 'none' ? { fill: style.fill } : {}),
    ...(style.strokeWidth > 0
      ? { stroke: style.stroke, strokeWidth: style.strokeWidth }
      : {}),
  }
  shapePaintCache.set(style, paint)
  return paint
}

const cardConnectorPaintCache = {
  light: new WeakMap<
    CanvasElementStyle,
    { line: RenderPaint; arrow: RenderPaint }
  >(),
  dark: new WeakMap<
    CanvasElementStyle,
    { line: RenderPaint; arrow: RenderPaint }
  >(),
}

function connectorPaints(
  style: CanvasElementStyle,
  look?: CardLook,
): {
  line: RenderPaint
  arrow: RenderPaint
} {
  const cache = isCard(look)
    ? cardConnectorPaintCache[look.theme]
    : connectorPaintCache
  const cached = cache.get(style)
  if (cached) return cached
  const line: RenderPaint = isCard(look)
    ? cardConnectorPaint(style, look.theme)
    : {
        stroke: style.stroke,
        strokeWidth: style.strokeWidth,
      }
  const arrow: RenderPaint = {
    ...line,
    lineJoin: 'round',
    lineCap: 'round',
  }
  const paints = { line, arrow }
  cache.set(style, paints)
  return paints
}

function drawShape(
  target: PersistentRenderTarget,
  element: CanvasElement,
  look?: CardLook,
): void {
  const filled = element.style.fill !== 'none'
  const stroked = element.style.strokeWidth > 0
  if (!filled && !stroked) return
  const card = isCard(look) && isCardShape(element)
  const cardLook = card ? cardShapePaint(element, look.theme) : null
  const paint = cardLook ? cardLook.paint : shapePaint(element.style)
  if (element.kind === 'rectangle') {
    target.rect(
      element.x,
      element.y,
      element.width,
      element.height,
      cardLook ? cardLook.radius : effectiveCornerRadius(element),
      paint,
    )
  } else if (element.kind === 'ellipse') {
    target.ellipse(
      element.x + element.width / 2,
      element.y + element.height / 2,
      element.width / 2,
      element.height / 2,
      paint,
    )
  } else {
    const { x, y, width, height } = element
    const cx = x + width / 2
    target.beginPath()
    target.moveTo(cx, y)
    if (element.kind === 'diamond') {
      target.lineTo(x + width, y + height / 2)
      target.lineTo(cx, y + height)
      target.lineTo(x, y + height / 2)
    } else {
      target.lineTo(x + width, y + height)
      target.lineTo(x, y + height)
    }
    target.closePath()
    target.paintPath(paint)
  }
}

/**
 * The card's top row: a role chip (dot plus label) and the manual step. A
 * rectangle lays them out left and right; an ellipse, whose corners lie
 * outside its outline, centres them as one group. Without a role the dot takes
 * the stored stroke colour and the label is omitted.
 */
function drawCardTopRow(
  target: PersistentRenderTarget,
  element: CanvasElement,
  look: CardLook | undefined,
): void {
  if (!isCard(look) || cardTopRowHeight(element, look) === 0) return
  const role = effectiveRole(element)
  const accent = cardAccent(element, look.theme)
  const label = role ? (look.roleLabels ?? CARD_ROLE_LABELS)[role] : ''
  const step = element.style.step
  const chipSpec: CanvasFontSpec = {
    fontSize: 12,
    fontWeight: 'bold',
    fontStyle: 'normal',
  }
  const stepSpec: CanvasFontSpec = {
    fontSize: 11.5,
    fontWeight: 'normal',
    fontStyle: 'normal',
  }
  const dot = 3
  const gap = 6
  const labelWidth = label ? target.measureText(label, chipSpec) : 0
  const chipWidth = dot * 2 + (label ? gap + labelWidth : 0)
  const stepWidth = step ? target.measureText(step, stepSpec) : 0
  const left = element.x + TEXT_PADDING
  const right = element.x + element.width - TEXT_PADDING
  const centreY = element.y + TEXT_PADDING + CARD_TOP_ROW / 2 - 2
  let chipX = left
  let stepX = right - stepWidth
  if (element.kind === 'ellipse') {
    const total = chipWidth + (step ? gap * 2 + stepWidth : 0)
    chipX = element.x + element.width / 2 - total / 2
    stepX = chipX + chipWidth + gap * 2
  }
  target.ellipse(chipX + dot, centreY, dot, dot, { fill: accent })
  if (label) {
    target.beginText(chipSpec, accent)
    target.textLine(
      label,
      chipX + dot * 2 + gap,
      centreY - chipSpec.fontSize / 2,
    )
    target.endText()
  }
  if (step) {
    target.beginText(stepSpec, CARD[look.theme].muted)
    target.textLine(step, stepX, centreY - stepSpec.fontSize / 2)
    target.endText()
  }
}

/**
 * Draw a table in WORLD space: the opaque surface, cell fills, the header tint, the grid, then each
 * cell's text through the same code a board label uses.
 *
 * Cells are drawn with no card look on purpose: a table is a grid, not a card.
 */
function drawTable(
  target: PersistentRenderTarget,
  element: CanvasElement,
  theme: CanvasTheme,
  openCellKey?: string,
  zoom = 1,
  cull?: WorldRect,
): void {
  const table = element.table
  if (!table) return
  const allCells = tableCellRects(element)
  // A cell whose rect misses the cull rect paints nothing the viewer can see:
  // its fill is inside the rect. Its text is checked separately below, since
  // text taller than its cell runs on past the bottom edge.
  const cells = cull
    ? allCells.filter(({ rect }) => rectsOverlap(cull, rect))
    : allCells
  for (const { rowId, colId, rect } of cells) {
    const cell = lookupCell(table.cells, cellKey(rowId, colId))
    const header = table.headerRow && table.rows[0].id === rowId
    // A cell fill of its own wins over the header tint.
    const fill = cell?.fill
      ? tableFillPaint(cell.fill, theme)
      : header
        ? TABLE_TOKENS[theme].header
        : null
    // Opaque surface first, so the board's dot grid never shows through a cell.
    target.rect(rect.x, rect.y, rect.width, rect.height, 0, {
      fill: CARD[theme].surface,
    })
    if (fill) {
      target.rect(rect.x, rect.y, rect.width, rect.height, 0, { fill })
    }
  }
  const { strokeWidth } = element.style
  const stroke = tableGridColor(element.style.stroke, theme)
  if (strokeWidth > 0) {
    // Every inner grid line in one path, then the outer border.
    target.beginPath()
    let x = element.x
    for (const col of table.cols.slice(0, -1)) {
      x += col.width
      target.moveTo(x, element.y)
      target.lineTo(x, element.y + element.height)
    }
    let y = element.y
    for (const row of table.rows.slice(0, -1)) {
      y += row.height
      target.moveTo(element.x, y)
      target.lineTo(element.x + element.width, y)
    }
    target.paintPath({ stroke, strokeWidth })
    target.rect(element.x, element.y, element.width, element.height, 0, {
      stroke,
      strokeWidth,
    })
  }
  for (const { rowId, colId, rect } of allCells) {
    // The cell being edited is drawn by its own virtual text element.
    if (cellKey(rowId, colId) === openCellKey) continue
    const cell = lookupCell(table.cells, cellKey(rowId, colId))
    if (!cell || cell.text.length === 0) continue
    if (!cellTextReadable(element.style.fontSize, cell.textRuns, zoom)) continue
    const virtual = cellTextElement(element, rowId, colId)
    if (!virtual) continue
    if (
      cull &&
      !rectsOverlap(cull, rect) &&
      !textReachesView(virtual, cull, target, undefined)
    ) {
      continue
    }
    const header = table.headerRow && table.rows[0].id === rowId
    const style = tableCellTextStyle(
      virtual.style,
      tableCellBackdrop(cell.fill, header, theme),
    )
    drawElementText(
      target,
      style === virtual.style ? virtual : { ...virtual, style },
      theme,
    )
  }
}

/**
 * True when the cell's largest font draws at least `TABLE_TEXT_MIN_SCREEN_PX`
 * tall. The element font is checked first, so the runs are only walked when
 * that font alone is too small.
 */
function cellTextReadable(
  baseFontSize: number,
  runs: ReadonlyArray<{ fontSize?: number }> | undefined,
  zoom: number,
): boolean {
  if (baseFontSize * zoom >= TABLE_TEXT_MIN_SCREEN_PX) return true
  return (runs ?? []).some(
    (run) => (run.fontSize ?? 0) * zoom >= TABLE_TEXT_MIN_SCREEN_PX,
  )
}

/**
 * The live "rows x columns" label over a table being drawn, in SCREEN space so
 * it stays one size at every zoom.
 */
function drawTableDraftLabel(
  ctx: CanvasRenderingContext2D,
  draft: CanvasElement,
  camera: Camera,
  theme: CanvasTheme,
): void {
  const table = draft.table
  if (!table) return
  const rect = worldRectToScreen(camera, bounds(draft))
  const label = `${table.rows.length} \u00d7 ${table.cols.length}`
  const spec: CanvasFontSpec = {
    fontSize: 12,
    fontWeight: 'bold',
    fontStyle: 'normal',
  }
  ctx.save()
  ctx.font = canvasFont(spec)
  const padX = 8
  const width = ctx.measureText(label).width + padX * 2
  const height = 22
  const x = rect.x
  const y = Math.max(4, rect.y - height - 6)
  ctx.fillStyle = CHROME[theme].accent
  ctx.fillRect(x, y, width, height)
  ctx.fillStyle = '#ffffff'
  ctx.textBaseline = 'middle'
  ctx.fillText(label, x + padX, y + height / 2)
  ctx.restore()
}

/**
 * Draw one element in WORLD space. The caller has already applied the camera
 * transform, so this function uses raw world coordinates throughout.
 *
 * `emphasized` (canvas-element-grouping tactical plan, Wave 6) is true when
 * `element` is hovered OR selected — the ONLY thing a group's frame border
 * (below) currently reads it for. Every other kind ignores it; it is not a
 * general "highlight this element" switch.
 */
function drawElement(
  target: PersistentRenderTarget,
  element: CanvasElement,
  theme: CanvasTheme,
  emphasized = false,
  textSelection?: { start: number; end: number } | null,
  look?: CardLook,
  openCellKey?: string,
  zoom = 1,
  cull?: WorldRect,
): TextLayout | null {
  if (isCanvasShapeKind(element.kind)) {
    drawShape(target, element, look)
    drawCardTopRow(target, element, look)
  } else if (element.kind === 'table') {
    drawTable(target, element, theme, openCellKey, zoom, cull)
    // The cells draw their own text; the table has no label of its own.
    return null
  } else if (element.kind === 'image') {
    // A picture carries no label: there is no text to lay out.
    if (element.image) {
      target.image(element.x, element.y, element.width, element.height, {
        assetId: element.image.assetId,
      })
    }
    return null
  } else if (element.kind === 'group') {
    // A group has no fill/stroke style of its own (FR-031) — its frame is
    // drawn as fixed UI chrome, not as data. Persistent (FR-032: this must
    // render even for a group with zero members, so the branch keys on
    // `element.kind` alone, never on `childIds.length`) and low-emphasis at
    // rest so it reads as structure rather than as another shape; full
    // emphasis (the same `chrome.accent` selection already uses) when
    // hovered or selected, so the frame confirms what is about to be
    // grabbed before the user commits to a click.
    //
    // Drawn here in WORLD space (raw `element.x/y/width/height`, via
    // `bounds`), NOT via `worldRectToScreen` — unlike `drawSelectionOverlay`
    // (screen space, after the camera transform is popped), `drawElement`
    // runs INSIDE `drawScene`'s `ctx.save()`/`scale`/`translate` block, the
    // same place every shape's own border is drawn, so the frame scales
    // with zoom exactly the way a shape's stroke already does.
    const chrome = CHROME[theme]
    const frame = bounds(element)
    target.rect(frame.x, frame.y, frame.width, frame.height, 0, {
      stroke: emphasized ? chrome.accent : chrome.marqueeFill,
      strokeWidth: 1,
    })
  }

  return drawElementText(target, element, theme, textSelection, look)
}

/**
 * Draw one element's label in WORLD space and return the layout it used.
 *
 * Split out of `drawElement` so a table cell's virtual text element runs
 * through the SAME drawing code as a board label: one place decides wrapping,
 * runs, decorations and todo boxes.
 */
function drawElementText(
  target: PersistentRenderTarget,
  element: CanvasElement,
  theme: CanvasTheme,
  textSelection?: { start: number; end: number } | null,
  look?: CardLook,
): TextLayout | null {
  const text = element.text ?? ''
  if (text.length === 0) return null

  const fontSpec = fontSpecOf(element.style)
  const measure = (value: string, spec?: CanvasFontSpec) =>
    target.measureText(value, spec ?? fontSpec)
  const layout = layoutElementText(element, measure, look, target.textCaches)
  const frame = textFrame(element, look)
  const originY = textOriginY(element, layout, look)

  // Behind the glyphs: painted before the text so the letters stay legible.
  if (textSelection && textSelection.start !== textSelection.end) {
    for (const rect of selectionRects(
      layout,
      textSelection.start,
      textSelection.end,
    )) {
      target.rect(
        frame.x + rect.x,
        originY + rect.y,
        rect.width,
        rect.height,
        0,
        {
          fill: CHROME[theme].textSelection,
        },
      )
    }
  }

  const textColor = resolveTextColor(element.style, theme)
  // One <text> group for the whole label unless a line needs its own: a run
  // layout draws per piece, and a todo line is faded on its own.
  const grouped =
    !layout.mixed && !layout.lines.some((line) => line.todo !== undefined)
  if (grouped) target.beginText(fontSpec, textColor)
  const { fontSize, underline, strikethrough } = element.style
  const thickness = Math.max(1, fontSize / 14)
  for (const line of layout.lines) {
    const lineY = originY + line.top
    // A done todo line is struck through and faded, wrapped pieces included.
    const done = line.todo?.state === 'done'
    if (done) target.beginFade(DONE_TODO_ALPHA)
    if (line.todo?.box) {
      drawTodoBox(
        target,
        frame.x + line.todo.box.x,
        originY + line.todo.box.y,
        line.todo.box.width,
        done,
        textColor,
      )
    }
    if (line.pieces) {
      // A run-aware line: one pass per piece in its own font and colour. The
      // pieces share a baseline (see `LinePiece.offsetY`), so a smaller piece
      // sits lower in the line box and its decorations follow it.
      target.beginText(fontSpec, textColor)
      for (const piece of line.pieces) {
        const { segment } = piece
        const pieceX = frame.x + piece.x
        const pieceY = lineY + piece.offsetY
        target.textPiece(
          piece.text,
          pieceX,
          pieceY,
          {
            fontSize: segment.fontSize,
            fontWeight: segment.fontWeight,
            fontStyle: segment.fontStyle,
          },
          resolveColor(segment.color, theme),
        )
        if (piece.width <= 0) continue
        const pieceThickness = Math.max(1, segment.fontSize / 14)
        if (segment.underline) {
          target.textDecoration(
            pieceX,
            pieceY + segment.fontSize * 0.92,
            piece.width,
            pieceThickness,
          )
        }
        if (segment.strikethrough || done) {
          target.textDecoration(
            pieceX,
            pieceY + segment.fontSize * 0.55,
            piece.width,
            pieceThickness,
          )
        }
      }
      target.endText()
    } else {
      // The marker slot is the checkbox, not a glyph: draw the text after it.
      const skip = line.todo?.box ? 1 : 0
      const lineX = frame.x + line.carets[skip]
      if (!grouped) target.beginText(fontSpec, textColor)
      target.textLine(line.text.slice(skip), lineX, lineY)
      if (!grouped) target.endText()
      const lineWidth = line.carets[line.carets.length - 1] - line.carets[skip]
      if (lineWidth > 0) {
        if (underline) {
          target.textDecoration(
            lineX,
            lineY + fontSize * 0.92,
            lineWidth,
            thickness,
          )
        }
        if (strikethrough || done) {
          target.textDecoration(
            lineX,
            lineY + fontSize * 0.55,
            lineWidth,
            thickness,
          )
        }
      }
    }
    if (done) target.endFade()
  }
  if (grouped) target.endText()
  // Returned so `drawScene` can hand it to `drawCaret` instead of paying for
  // a second layout of the same string on the same frame.
  return layout
}

/**
 * Length of ONE arrowhead barb at a connector's target end, in WORLD units.
 *
 * The barb, not the head's reach back along the shaft: `arrowHead` splays the
 * barbs by `ARROW_HALF_ANGLE`, so the head reaches back less than this.
 */
export const CONNECTOR_ARROW_SIZE = 14

/**
 * Draw one connector in WORLD space — the caller has already applied the
 * camera transform, exactly as for `drawElement`.
 *
 * A connector is DATA, not an affordance, which is why it is drawn here under
 * the transform rather than in the screen-space overlay: its stroke should
 * thicken and thin with zoom the way a rectangle's border does. Handles and
 * selection outlines are the opposite case and stay in screen space.
 *
 * Returns whether anything was drawn. A null path is an ordinary board state,
 * not a fault — a deleted endpoint, or two elements sitting concentrically —
 * and it draws nothing rather than guessing at a position.
 */
function drawConnector(
  target: PersistentRenderTarget,
  element: CanvasElement,
  scene: Scene,
  preparedPath?: ReadonlyArray<Point> | null,
  look?: CardLook,
  lit?: { stroke: string; strokeWidth: number },
): boolean {
  const link = element.connector
  if (!link || element.style.strokeWidth <= 0) return false
  const path =
    preparedPath === undefined ? connectorPathOf(scene, element) : preparedPath
  if (!path || path.length < 2) return false

  // A `curved` connector is stroked as the cubic it IS, not as the 24-segment
  // sample of it that everything else reads. The sample count is fixed in
  // world space, so every chord in it grows on screen as the camera zooms in;
  // walking it drew a visible polygon at any real magnification.
  // `bezierCurveTo` is resolution-independent — the curve is exact at 800% for
  // the same one path command it costs at 100%.
  const curve =
    link.routing === 'curved' ? connectorCurveOf(scene, element) : null
  // A `straight` connector that bends over its last stretch is stroked as a
  // segment then a cubic, for the same reason.
  const tail =
    link.routing === 'straight' ? connectorTailOf(scene, element) : null
  const basePaints = connectorPaints(element.style, look)
  const paints = lit
    ? {
        line: { ...basePaints.line, ...lit },
        arrow: { ...basePaints.arrow, ...lit },
      }
    : basePaints

  target.beginPath()
  target.moveTo(
    curve ? curve.from.x : path[0].x,
    curve ? curve.from.y : path[0].y,
  )
  if (tail) {
    target.lineTo(tail.join.x, tail.join.y)
    target.cubicTo(
      tail.c0.x,
      tail.c0.y,
      tail.c1.x,
      tail.c1.y,
      tail.to.x,
      tail.to.y,
    )
  } else if (curve) {
    target.cubicTo(
      curve.c0.x,
      curve.c0.y,
      curve.c1.x,
      curve.c1.y,
      curve.to.x,
      curve.to.y,
    )
  } else {
    for (let index = 1; index < path.length; index += 1) {
      target.lineTo(path[index].x, path[index].y)
    }
  }
  target.paintPath(paints.line)

  // Oriented off the curve's exact arrival tangent where there is one, which
  // is the target face's own normal reversed — so the head lands square to the
  // shape rather than square to the last sampled chord. A bent tail's end
  // tangent orients it the same way. See `curveEndDirection`.
  const arrival = tail ?? curve
  const head = arrowHead(
    path,
    CONNECTOR_ARROW_SIZE,
    arrival ? curveEndDirection(arrival) : null,
  )
  if (head) {
    // An OPEN line arrowhead: the two barbs stroked THROUGH the tip, with no
    // closePath and no fill. `arrowHead` returns [tip, barbA, barbB], so the
    // chevron is drawn barbA -> tip -> barbB.
    //
    // It reuses the strokeStyle and lineWidth already set for the line above,
    // which keeps the head welded to its connector at every zoom and in every
    // colour. A FILLED head would additionally have to be painted in the
    // stroke colour rather than the element's own fill, because the engine's
    // default fill is a near-transparent tint meant to sit behind text -- not
    // a concern once the head is stroked.
    //
    // lineJoin/lineCap are restored: this ctx is shared with every element
    // drawn later in the same frame.
    target.beginPath()
    target.moveTo(head[1].x, head[1].y)
    target.lineTo(head[0].x, head[0].y)
    target.lineTo(head[2].x, head[2].y)
    target.paintPath(paints.arrow)
  }
  return true
}

/**
 * Draw the text caret in WORLD space, so it sits between the glyphs it was
 * measured against. Its width is `1 / zoom` world units, which is exactly one
 * screen pixel at any zoom.
 */
function drawCaret(
  ctx: CanvasRenderingContext2D,
  element: CanvasElement,
  caret: number,
  camera: Camera,
  theme: CanvasTheme,
  /**
   * The layout `drawElement` already produced for this element on this frame.
   *
   * Laying the text out costs one `measureText` per character per line (the
   * caret offsets), and the element being typed into is redrawn on every
   * keystroke AND on every 530ms blink — so recomputing here doubled the cost
   * of the one element most likely to be large. Null only when the element
   * has no text, which `drawElement` skips.
   */
  known: TextLayout | null,
  look?: CardLook,
): void {
  const layout =
    known ??
    layoutElementText(
      element,
      measurerFor(ctx, fontSpecOf(element.style)),
      look,
    )
  const local = pointFromCaret(layout, caret)
  const frame = textFrame(element, look)
  // `local.x` is already alignment-shifted (it comes from the line's carets);
  // only the vertical origin has to be resolved here.
  const originY = textOriginY(element, layout, look)

  ctx.strokeStyle = CHROME[theme].text
  ctx.lineWidth = 1 / camera.zoom
  ctx.beginPath()
  ctx.moveTo(frame.x + local.x, originY + local.y)
  ctx.lineTo(frame.x + local.x, originY + local.y + local.height)
  ctx.stroke()
}

/** Extra stroke width, in screen px, that marks a connector as selected. */
const CONNECTOR_SELECTION_WIDTH = 3

/**
 * Re-stroke a selected connector's own path in the accent colour.
 *
 * Screen space, like every other selection affordance: the highlight should
 * be the same visual weight at 0.1x and 2x zoom, whereas the connector's own
 * stroke underneath it scales because that stroke is data.
 */
function drawConnectorSelection(
  ctx: CanvasRenderingContext2D,
  element: CanvasElement,
  scene: Scene,
  camera: Camera,
  accent: string,
  /**
   * The theme's page-coloured chrome fill (`CHROME[theme].handleFill`), used
   * for the bend diamond's rim. Passed in rather than read from a module-level
   * palette here for the same reason `accent` is: this function is handed
   * resolved colours and never learns which theme is active.
   */
  rim: string,
): void {
  const link = element.connector
  if (!link) return
  const path = connectorPathOf(scene, element)
  if (!path || path.length < 2) return

  const curve = connectorCurveOf(scene, element)
  const tail = connectorTailOf(scene, element)

  ctx.save()
  ctx.strokeStyle = accent
  ctx.lineWidth = CONNECTOR_SELECTION_WIDTH
  ctx.beginPath()
  if (curve) {
    // The same two cubics `drawConnector` strokes, projected control point by
    // control point. Flattening here instead would put a
    // faceted halo under a smooth line, and the mismatch widens with the zoom.
    const projected = {
      from: worldToScreen(camera, curve.from),
      c0: worldToScreen(camera, curve.c0),
      c1: worldToScreen(camera, curve.c1),
      to: worldToScreen(camera, curve.to),
    }
    ctx.moveTo(projected.from.x, projected.from.y)
    ctx.bezierCurveTo(
      projected.c0.x,
      projected.c0.y,
      projected.c1.x,
      projected.c1.y,
      projected.to.x,
      projected.to.y,
    )
  } else if (tail) {
    // The straight part, then the tail's cubic, projected control point by
    // control point like the curve above.
    const from = worldToScreen(camera, tail.from)
    const join = worldToScreen(camera, tail.join)
    const c0 = worldToScreen(camera, tail.c0)
    const c1 = worldToScreen(camera, tail.c1)
    const to = worldToScreen(camera, tail.to)
    ctx.moveTo(from.x, from.y)
    ctx.lineTo(join.x, join.y)
    ctx.bezierCurveTo(c0.x, c0.y, c1.x, c1.y, to.x, to.y)
  } else {
    const first = worldToScreen(camera, path[0])
    ctx.moveTo(first.x, first.y)
    for (let i = 1; i < path.length; i += 1) {
      const p = worldToScreen(camera, path[i])
      ctx.lineTo(p.x, p.y)
    }
  }
  ctx.stroke()

  // The two grips that MOVE an end. Hollow accent-ringed circles — deliberately
  // neither the resize grip's square nor the creation handle's filled `+`
  // circle, because all three can be on screen at once and they do different
  // things.
  const grips = connectorEndpointRects(camera, path)
  if (grips) {
    for (const end of CONNECTOR_ENDS) {
      const rect = grips[end]
      // ATTACHED reads as solid, FREE as hollow. Without the distinction a
      // connector gives no answer to "is this end actually joined to the
      // shape, or just lying on top of it?" — the two look identical the
      // moment a shape's edge happens to pass under a loose end.
      const attached = link[end].kind === 'element'
      ctx.beginPath()
      ctx.arc(
        rect.x + rect.width / 2,
        rect.y + rect.height / 2,
        CONNECTOR_ENDPOINT_SIZE / 2,
        0,
        Math.PI * 2,
      )
      ctx.fillStyle = attached ? accent : '#ffffff'
      ctx.fill()
      ctx.lineWidth = 2
      ctx.strokeStyle = accent
      // A free end also gets a dashed ring, so the difference survives a
      // theme where the accent and the page are close in value.
      ctx.setLineDash(attached ? [] : [3, 3])
      ctx.stroke()
      ctx.setLineDash([])
    }
  }

  // The grip that BENDS the line. A DIAMOND — a fourth silhouette, because by
  // now four affordances can share a screen and the endpoint note above only
  // accounted for three: the resize grip's axis-aligned square, the creation
  // handle's filled `+` circle, the endpoint's hollow-or-solid ring, and this.
  // A fifth circle would have been indistinguishable from an endpoint grip at
  // a glance, and a second square from a resize grip, so the one silhouette
  // left that survives being 11px wide is a square turned 45 degrees.
  //
  // `curved` ONLY, matching `connectorPath`: a straight line and an elbow have
  // no bow to drag, so a grip on them would be an affordance that does
  // nothing. Input gates the press on the same condition — export-what-you-
  // draw in both directions, the same rule the resize-grip block obeys for a
  // connector's placeholder bounds.
  if (link.routing === 'curved') {
    const bend = connectorBendRect(camera, path)
    if (bend) {
      const cx = bend.x + bend.width / 2
      const cy = bend.y + bend.height / 2
      const reach = CONNECTOR_BEND_SIZE / 2
      ctx.beginPath()
      ctx.moveTo(cx, cy - reach)
      ctx.lineTo(cx + reach, cy)
      ctx.lineTo(cx, cy + reach)
      ctx.lineTo(cx - reach, cy)
      ctx.closePath()
      // Filled accent with a light rim, the same figure/ground inversion the
      // creation handle uses against the resize grip — the rim is what keeps
      // it visible where the diamond sits on top of the accent-coloured
      // selection stroke it is centred on.
      ctx.fillStyle = accent
      ctx.fill()
      ctx.lineWidth = 2
      ctx.strokeStyle = rim
      ctx.stroke()
    }
  }
  ctx.restore()
}

/**
 * Highlight the element the connector being dragged would attach to, and mark
 * the exact point on its border where it would land.
 *
 * This is the answer to "will this connect, and where?" DURING the drag rather
 * than after it. Both drags that produce a connector feed it — a connector END
 * and a creation-handle drag — and its ABSENCE means something different to
 * each: releasing a connector end over empty board DETACHES it, while
 * releasing a creation-handle drag there CREATES a new element.
 *
 * Tinted as well as ringed. A ring alone is easy to miss mid-gesture, when the
 * eye is following the line rather than the shape, and the creation-handle
 * drag made that expensive — a miss there does not fail quietly, it leaves a
 * stray element behind that costs an undo.
 *
 * Screen space, like every other affordance — an outline drawn in world units
 * would be hairline at 0.1x zoom and heavy at 2x.
 */
function drawAttachCandidate(
  ctx: CanvasRenderingContext2D,
  camera: Camera,
  element: CanvasElement,
  attach: ConnectorAttach,
  accent: string,
  rim: string,
): void {
  const rect = worldRectToScreen(camera, element)
  const halo = {
    x: rect.x - ATTACH_CANDIDATE_INSET,
    y: rect.y - ATTACH_CANDIDATE_INSET,
    width: rect.width + ATTACH_CANDIDATE_INSET * 2,
    height: rect.height + ATTACH_CANDIDATE_INSET * 2,
  }
  ctx.save()

  // A rectangle and a text block ARE their box, and keep the `fillRect` /
  // `strokeRect` pair the renderer has always used for them. Every other kind
  // is highlighted on its DRAWN outline, because that outline is what the drop
  // is tested against: a box around an ellipse would promise the four corners
  // that a release there does not accept, which is the same
  // export-what-you-draw lie in a different costume.
  const boxed = element.kind === 'rectangle' || element.kind === 'text'
  ctx.fillStyle = accent
  ctx.strokeStyle = accent
  ctx.lineWidth = ATTACH_CANDIDATE_WIDTH
  if (boxed) {
    ctx.globalAlpha = ATTACH_CANDIDATE_WASH
    ctx.fillRect(halo.x, halo.y, halo.width, halo.height)
    ctx.globalAlpha = 1
    ctx.strokeRect(halo.x, halo.y, halo.width, halo.height)
  } else {
    // Traced in SCREEN space from a screen-sized copy of the element — the
    // whole overlay is drawn with the camera transform already popped, and a
    // world-space outline would be hairline at 0.1x zoom.
    const screenElement = { ...element, ...halo }
    if (screenElement.kind === 'ellipse') {
      ctx.beginPath()
      ctx.ellipse(
        halo.x + halo.width / 2,
        halo.y + halo.height / 2,
        halo.width / 2,
        halo.height / 2,
        0,
        0,
        Math.PI * 2,
      )
      ctx.closePath()
    } else {
      traceCanvasPath(ctx, shapePath(screenElement))
    }
    ctx.globalAlpha = ATTACH_CANDIDATE_WASH
    ctx.fill()
    ctx.globalAlpha = 1
    ctx.stroke()
  }

  const spot = worldToScreen(
    camera,
    clipToOutline(
      element,
      element.kind,
      attachPoint(element, attach),
      effectiveCornerRadius(element),
    ),
  )
  ctx.beginPath()
  ctx.arc(spot.x, spot.y, ATTACH_SPOT_SIZE / 2, 0, Math.PI * 2)
  ctx.fillStyle = accent
  ctx.fill()
  ctx.lineWidth = ATTACH_SPOT_RIM_WIDTH
  ctx.strokeStyle = rim
  ctx.stroke()
  ctx.restore()
}

/**
 * Draw the four directional creation handles around an element, in SCREEN
 * space.
 *
 * A filled accent circle with a light `+`, which is the INVERSE of the resize
 * grips' light square with an accent border. That contrast is functional, not
 * decorative: the two affordances sit within a few pixels of each other on
 * the same four edge midpoints, and a user has to be able to tell at a glance
 * which one resizes and which one creates.
 *
 * The circle is drawn at `CREATION_HANDLE_SIZE` but grabbed at
 * `CREATION_HANDLE_HIT` — `creationHandleRects` owns the latter, and input
 * uses it directly rather than re-deriving anything from what is drawn here.
 */
function drawCreationHandles(
  ctx: CanvasRenderingContext2D,
  camera: Camera,
  element: CanvasElement,
  accent: string,
  plus: string,
): void {
  const rects = creationHandleRects(camera, element)
  const radius = CREATION_HANDLE_SIZE / 2
  const arm = radius * 0.5

  ctx.save()
  for (const direction of CREATION_HANDLE_DIRECTIONS) {
    const rect = rects[direction]
    const cx = rect.x + rect.width / 2
    const cy = rect.y + rect.height / 2

    ctx.fillStyle = accent
    ctx.beginPath()
    ctx.arc(cx, cy, radius, 0, Math.PI * 2)
    ctx.fill()

    ctx.strokeStyle = plus
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(cx - arm, cy)
    ctx.lineTo(cx + arm, cy)
    ctx.moveTo(cx, cy - arm)
    ctx.lineTo(cx, cy + arm)
    ctx.stroke()
  }
  ctx.restore()
}

/**
 * Draw the dashed rubber band from a creation handle's source element to
 * wherever the pointer currently is.
 *
 * Dashed, and from the source's CENTRE rather than from the handle that was
 * grabbed: the gesture's meaning is "connect this element to whatever I drop
 * on", and anchoring at the centre reads that way at any angle, including
 * when the pointer has swung round to the opposite side of the element.
 *
 * Silently does nothing when the source has vanished mid-drag (a
 * collaborator's delete), which the gesture's own end handler also tolerates.
 */
function drawQuickCreatePreview(
  ctx: CanvasRenderingContext2D,
  scene: Scene,
  camera: Camera,
  quickCreate: { fromId: string; toWorld: Point },
  accent: string,
): void {
  const source = scene.byId.get(quickCreate.fromId)
  if (!source) return
  const from = worldToScreen(camera, {
    x: source.x + source.width / 2,
    y: source.y + source.height / 2,
  })
  const to = worldToScreen(camera, quickCreate.toWorld)

  ctx.save()
  ctx.strokeStyle = accent
  ctx.lineWidth = 2
  ctx.setLineDash([6, 4])
  ctx.beginPath()
  ctx.moveTo(from.x, from.y)
  ctx.lineTo(to.x, to.y)
  ctx.stroke()
  ctx.setLineDash([])
  ctx.restore()
}

/**
 * The picked cells of a selected table, and the row and column grabbers, in
 * SCREEN space. Grabbers are drawn only for the table that is the one selection
 * and not while a cell is open for typing.
 */
function drawTableSelection(
  ctx: CanvasRenderingContext2D,
  scene: Scene,
  camera: Camera,
  selection: RenderSelection,
  chrome: (typeof CHROME)[CanvasTheme],
): void {
  const picked = selection.tableSelection ?? null
  const soleId = selection.ids.size === 1 ? [...selection.ids][0] : undefined
  const element = scene.byId.get(picked?.tableId ?? soleId ?? '')
  const table = element?.table
  if (!element || !table || soleId !== element.id) return

  const rects = tableCellRects(element)
  const rectOf = new Map(
    rects.map((cell) => [cellKey(cell.rowId, cell.colId), cell.rect]),
  )
  const chosen = picked ? selectionCells(table, picked) : []
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  ctx.save()
  ctx.fillStyle = chrome.marqueeFill
  for (const { rowId, colId } of chosen) {
    const rect = rectOf.get(cellKey(rowId, colId))
    if (!rect) continue
    const r = worldRectToScreen(camera, rect)
    if (chosen.length > 1) ctx.fillRect(r.x, r.y, r.width, r.height)
    minX = Math.min(minX, r.x)
    minY = Math.min(minY, r.y)
    maxX = Math.max(maxX, r.x + r.width)
    maxY = Math.max(maxY, r.y + r.height)
  }
  if (minX !== Infinity) {
    ctx.strokeStyle = chrome.accent
    ctx.lineWidth = 2
    ctx.strokeRect(minX + 1, minY + 1, maxX - minX - 2, maxY - minY - 2)
  }

  if (!selection.editing) {
    const grips =
      selection.tableGrips?.tableId === element.id ? selection.tableGrips : null
    const pickedRow = picked?.kind === 'row' ? picked.rowId : null
    const pickedCol = picked?.kind === 'col' ? picked.colId : null
    const firstCol = table.cols[0].id
    const firstRow = table.rows[0].id
    // The hovered grabber tints the whole row or column a click would pick.
    if (grips?.over) {
      ctx.fillStyle = chrome.gripTint
      const cells =
        grips.over.kind === 'row'
          ? selectionCells(table, {
              tableId: element.id,
              kind: 'row',
              rowId: grips.over.rowId,
            })
          : selectionCells(table, {
              tableId: element.id,
              kind: 'col',
              colId: grips.over.colId,
            })
      for (const { rowId, colId } of cells) {
        const rect = rectOf.get(cellKey(rowId, colId))
        if (!rect) continue
        const r = worldRectToScreen(camera, rect)
        ctx.fillRect(r.x, r.y, r.width, r.height)
      }
    }
    for (const row of table.rows) {
      if (row.id !== grips?.rowId && row.id !== pickedRow) continue
      const rect = rectOf.get(cellKey(row.id, firstCol))
      if (!rect) continue
      const r = worldRectToScreen(camera, rect)
      drawGrabber(
        ctx,
        'row',
        r,
        row.id === pickedRow
          ? 'selected'
          : grips?.over?.kind === 'row' && grips.over.rowId === row.id
            ? 'hover'
            : 'rest',
        chrome,
      )
    }
    for (const col of table.cols) {
      if (col.id !== grips?.colId && col.id !== pickedCol) continue
      const rect = rectOf.get(cellKey(firstRow, col.id))
      if (!rect) continue
      const r = worldRectToScreen(camera, rect)
      drawGrabber(
        ctx,
        'col',
        r,
        col.id === pickedCol
          ? 'selected'
          : grips?.over?.kind === 'col' && grips.over.colId === col.id
            ? 'hover'
            : 'rest',
        chrome,
      )
    }
    const hover = selection.tableAffordance
    if (hover && hover.tableId === element.id) {
      drawTableAffordance(ctx, element, camera, hover.affordance, chrome)
    }
  }
  ctx.restore()
}

/** A grabber pill's long side and thickness on screen, in px. */
const GRABBER_LONG_PX = 28
const GRABBER_THICK_PX = 10
/** Clear space between a grabber pill and the resize handles on the table edge, in px. */
const GRABBER_HANDLE_GAP_PX = 2

/**
 * One row or column grabber pill in SCREEN space. `rect` is the row's first
 * cell (row) or the column's first cell (col). The pill sits outside the
 * table edge, past the part of the edge's resize handles that reaches out
 * (`HANDLE_SIZE / 2`), so the middle row's or column's pill never covers the
 * edge's middle handle. It stays inside the strip `gripAtPoint` hits
 * (`TABLE_GRIP_PX`), so all of the pill is pressable.
 */
export function grabberRect(
  axis: TableGrip['kind'],
  rect: ScreenRect,
): ScreenRect {
  const isRow = axis === 'row'
  const span = isRow ? rect.height : rect.width
  const long = Math.max(8, Math.min(GRABBER_LONG_PX, span - 4))
  const outside = HANDLE_SIZE / 2 + GRABBER_HANDLE_GAP_PX + GRABBER_THICK_PX
  return isRow
    ? {
        x: rect.x - outside,
        y: rect.y + (rect.height - long) / 2,
        width: GRABBER_THICK_PX,
        height: long,
      }
    : {
        x: rect.x + (rect.width - long) / 2,
        y: rect.y - outside,
        width: long,
        height: GRABBER_THICK_PX,
      }
}

/** One row or column grabber in SCREEN space: the pill of `grabberRect` with a grip of six dots. */
function drawGrabber(
  ctx: CanvasRenderingContext2D,
  axis: TableGrip['kind'],
  rect: ScreenRect,
  state: 'rest' | 'hover' | 'selected',
  chrome: (typeof CHROME)[CanvasTheme],
): void {
  const isRow = axis === 'row'
  const { x, y, width: w, height: h } = grabberRect(axis, rect)
  ctx.save()
  ctx.fillStyle = state === 'rest' ? chrome.gripFill : chrome.accent
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, Math.min(w, h) / 2)
  ctx.fill()
  ctx.fillStyle = state === 'rest' ? chrome.gripGlyph : '#ffffff'
  // Six dots, 2 across the short side and 3 along the long: the grip.
  const cx = x + w / 2
  const cy = y + h / 2
  for (let along = -1; along <= 1; along += 1) {
    for (let across = -1; across <= 1; across += 2) {
      const dx = isRow ? across * 2 : along * 4
      const dy = isRow ? along * 4 : across * 2
      ctx.beginPath()
      ctx.arc(cx + dx, cy + dy, 1, 0, Math.PI * 2)
      ctx.fill()
    }
  }
  ctx.restore()
}

/** A "+" button: a ring with a plus, centred in a screen rect. */
function drawPlusButton(
  ctx: CanvasRenderingContext2D,
  rect: ScreenRect,
  chrome: (typeof CHROME)[CanvasTheme],
  faded: boolean,
): void {
  const cx = rect.x + rect.width / 2
  const cy = rect.y + rect.height / 2
  const radius = TABLE_PLUS_PX / 2
  ctx.save()
  ctx.globalAlpha = faded ? 0.55 : 1
  ctx.fillStyle = chrome.handleFill
  ctx.strokeStyle = chrome.accent
  ctx.lineWidth = 1.5
  ctx.beginPath()
  ctx.arc(cx, cy, radius, 0, Math.PI * 2)
  ctx.fill()
  ctx.stroke()
  ctx.beginPath()
  ctx.moveTo(cx - 4, cy)
  ctx.lineTo(cx + 4, cy)
  ctx.moveTo(cx, cy - 4)
  ctx.lineTo(cx, cy + 4)
  ctx.stroke()
  ctx.restore()
}

/**
 * The hover affordance of a selected table, in SCREEN space: the "+" button of
 * an inner border, the append bar past the last row or column, or the border
 * about to be dragged. Drawn from the same rects the hit test uses.
 */
function drawTableAffordance(
  ctx: CanvasRenderingContext2D,
  element: CanvasElement,
  camera: Camera,
  affordance: TableAffordance,
  chrome: (typeof CHROME)[CanvasTheme],
): void {
  const zoom = camera.zoom
  if (affordance.kind === 'append-col' || affordance.kind === 'append-row') {
    const r = worldRectToScreen(
      camera,
      tableAppendRect(
        element,
        affordance.kind === 'append-col' ? 'col' : 'row',
        zoom,
      ),
    )
    ctx.save()
    ctx.globalAlpha = 0.85
    ctx.fillStyle = chrome.accent
    ctx.fillRect(r.x, r.y, r.width, r.height)
    ctx.globalAlpha = 1
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = 2
    const cx = r.x + r.width / 2
    const cy = r.y + r.height / 2
    ctx.beginPath()
    ctx.moveTo(cx - 5, cy)
    ctx.lineTo(cx + 5, cy)
    ctx.moveTo(cx, cy - 5)
    ctx.lineTo(cx, cy + 5)
    ctx.stroke()
    ctx.restore()
    return
  }
  const isCol =
    affordance.kind === 'insert-col' || affordance.kind === 'border-col'
  const at = affordanceBorderAt(element, affordance)
  if (at === null) return
  const button = worldRectToScreen(
    camera,
    tablePlusRect(element, isCol ? 'col' : 'row', at, zoom),
  )
  if (affordance.kind === 'border-col' || affordance.kind === 'border-row') {
    const table = worldRectToScreen(camera, element)
    ctx.save()
    ctx.strokeStyle = chrome.accent
    ctx.lineWidth = 2
    ctx.beginPath()
    if (isCol) {
      const x = button.x + button.width / 2
      ctx.moveTo(x, table.y)
      ctx.lineTo(x, table.y + table.height)
    } else {
      const y = button.y + button.height / 2
      ctx.moveTo(table.x, y)
      ctx.lineTo(table.x + table.width, y)
    }
    ctx.stroke()
    ctx.restore()
  }
  drawPlusButton(ctx, button, chrome, affordance.kind.startsWith('border'))
}

/**
 * Draw selection outlines, resize grips and the marquee in SCREEN space.
 *
 * Called with the camera transform already popped: everything here is in CSS
 * pixels, which is what keeps a grip 8px wherever the zoom is. The half-pixel
 * offsets put a 1px stroke on a pixel centre instead of straddling two.
 */
function drawSelectionOverlay(
  ctx: CanvasRenderingContext2D,
  scene: Scene,
  camera: Camera,
  selection: RenderSelection,
  theme: CanvasTheme,
): void {
  const chrome = CHROME[theme]
  const selected: Array<CanvasElement> = []
  for (const element of scene.elements) {
    if (selection.ids.has(element.id)) selected.push(element)
  }

  ctx.lineWidth = 1
  ctx.strokeStyle = chrome.accent
  for (const element of selected) {
    if (element.connector) {
      // A connector has no rectangle to outline — its stored bounds are a 1x1
      // placeholder that would draw a dot at the origin. It is highlighted by
      // re-stroking its own path instead, thickened and in the accent colour.
      drawConnectorSelection(
        ctx,
        element,
        scene,
        camera,
        chrome.accent,
        chrome.handleFill,
      )
      continue
    }
    const r = worldRectToScreen(camera, element)
    ctx.strokeRect(
      r.x + 0.5,
      r.y + 0.5,
      Math.max(0, r.width - 1),
      Math.max(0, r.height - 1),
    )
  }

  // Grips on EVERY selected element — one selected element or ten, the mark
  // is the same one a click puts on a shape. They only resize on a selection
  // of exactly one, which is what `use-canvas-input` hit-tests; on a
  // multi-selection they report "selected" and a press on one falls through
  // to the move gesture. Grips used to be drawn for a single selection only,
  // which left a marquee looking like it had selected nothing: the outline
  // above is stroked in `chrome.accent`, and that IS
  // `DEFAULT_ELEMENT_STYLE.stroke`, so a default-styled rectangle had its own
  // border repainted the colour it already was.
  //
  // Never for a connector: it has no independent bounds, so `handleRects`
  // would pile all eight onto its 1x1 placeholder.
  if (!selection.editing) {
    for (const element of selected) {
      if (element.connector) continue
      const grips = handleRects(camera, element)
      for (const handle of resizeHandlesOf(element)) {
        const g = grips[handle]
        ctx.fillStyle = chrome.handleFill
        ctx.fillRect(g.x, g.y, g.width, g.height)
        ctx.strokeStyle = chrome.accent
        ctx.strokeRect(g.x + 0.5, g.y + 0.5, g.width - 1, g.height - 1)
      }
    }
  }

  drawTableSelection(ctx, scene, camera, selection, chrome)

  const handleTarget = creationHandleTarget(scene, selection)
  if (handleTarget) {
    drawCreationHandles(
      ctx,
      camera,
      handleTarget,
      chrome.accent,
      chrome.handleFill,
    )
  }

  if (selection.quickCreate) {
    drawQuickCreatePreview(
      ctx,
      scene,
      camera,
      selection.quickCreate,
      chrome.accent,
    )
  }

  if (selection.connectorAttach) {
    const candidate = scene.byId.get(selection.connectorAttach.elementId)
    if (candidate) {
      drawAttachCandidate(
        ctx,
        camera,
        candidate,
        selection.connectorAttach.attach,
        chrome.accent,
        chrome.handleFill,
      )
    }
  }

  if (selection.marquee) {
    const r = worldRectToScreen(camera, selection.marquee)
    ctx.fillStyle = chrome.marqueeFill
    ctx.fillRect(r.x, r.y, r.width, r.height)
    ctx.strokeStyle = chrome.accent
    ctx.setLineDash([4, 4])
    ctx.strokeRect(r.x + 0.5, r.y + 0.5, r.width, r.height)
    ctx.setLineDash([])
  }

  // Last, so a guide is never hidden under a grip or an outline: it is the
  // one piece of chrome the user is reading at that exact moment.
  drawAlignmentGuides(ctx, camera, selection.alignmentGuides)
}

/**
 * Rose rather than the selection accent or the undo amber, for the same
 * reason those two differ from each other: three different reports need three
 * different colours, and "these edges line up" must not read as "this is
 * selected". Fixed rather than themed — a 1px hairline has no fill to carry a
 * theme, and this hue clears both backgrounds, the same exception
 * `HIGHLIGHT_COLOR` takes.
 */
export const ALIGNMENT_GUIDE_COLOR = '#f43f5e'

/**
 * Draw the in-flight alignment guides in SCREEN space, after the camera
 * transform has been popped — a world-space hairline would be 0.1px at
 * minimum zoom and invisible, which is the whole reason every affordance in
 * this overlay is drawn here rather than in the transform.
 *
 * Each guide is extended by half a pixel past both ends so that two
 * perpendicular guides meeting at a corner actually close it instead of
 * leaving a one-pixel notch.
 */
function drawAlignmentGuides(
  ctx: CanvasRenderingContext2D,
  camera: Camera,
  guides: RenderSelection['alignmentGuides'],
): void {
  if (!guides || guides.length === 0) return
  ctx.save()
  ctx.lineWidth = 1
  ctx.strokeStyle = ALIGNMENT_GUIDE_COLOR
  ctx.beginPath()
  for (const guide of guides) {
    // The two ends of the segment, expressed as world points, so the ONE
    // transform in `camera.ts` does the conversion (rule 1 in this file's
    // header) instead of a hand-written multiply per axis.
    const start =
      guide.axis === 'x'
        ? { x: guide.position, y: guide.from }
        : { x: guide.from, y: guide.position }
    const end =
      guide.axis === 'x'
        ? { x: guide.position, y: guide.to }
        : { x: guide.to, y: guide.position }
    const a = worldToScreen(camera, start)
    const b = worldToScreen(camera, end)
    // The half-pixel offset puts the hairline on a pixel centre rather than
    // straddling two, exactly as the outlines above do.
    if (guide.axis === 'x') {
      const x = Math.round(a.x) + 0.5
      ctx.moveTo(x, a.y - 0.5)
      ctx.lineTo(x, b.y + 0.5)
    } else {
      const y = Math.round(a.y) + 0.5
      ctx.moveTo(a.x - 0.5, y)
      ctx.lineTo(b.x + 0.5, y)
    }
  }
  ctx.stroke()
  ctx.restore()
}

/**
 * Amber rather than the selection accent (blue): a highlight reports "undo
 * just touched this", a distinct event from "this is selected", and reusing
 * the accent colour would make the two indistinguishable when both are true
 * at once. Fixed rather than themed — it needs to read clearly against
 * either background, the same reasoning `resolveTextColor` already uses for
 * the engine's one themed exception.
 */
export const HIGHLIGHT_COLOR = '#f59e0b'

/** Screen-space gap outside the element's own bounds, so the ring clears the resize grips instead of colliding with them. */
export const HIGHLIGHT_INSET = 4

/**
 * Draw the post-undo/redo highlight ring, in SCREEN space, after the camera
 * transform has been popped — same reasoning as `drawSelectionOverlay`: a
 * ring drawn in world space would be the wrong screen size at every zoom
 * except 1.
 *
 * Silently does nothing when the highlighted element no longer exists (a
 * refused undo whose target was deleted) or the caller's `intensity` has
 * already decayed to 0 — both are ordinary end states, not errors.
 */
function drawHighlight(
  ctx: CanvasRenderingContext2D,
  scene: Scene,
  camera: Camera,
  highlight: RenderSelection['highlight'],
): void {
  if (!highlight) return
  const element = scene.byId.get(highlight.elementId)
  if (!element) return
  const intensity = Math.max(0, Math.min(1, highlight.intensity))
  if (intensity === 0) return

  const r = worldRectToScreen(camera, element)
  ctx.save()
  ctx.globalAlpha = intensity
  ctx.lineWidth = 3
  ctx.strokeStyle = HIGHLIGHT_COLOR
  ctx.strokeRect(
    r.x - HIGHLIGHT_INSET,
    r.y - HIGHLIGHT_INSET,
    r.width + HIGHLIGHT_INSET * 2,
    r.height + HIGHLIGHT_INSET * 2,
  )
  ctx.restore()
}

/** Screen-space margin kept around the viewport when culling, in px. */
export const CULL_MARGIN_PX = 64
/** Floor for the world-space margin, so shadows and strokes at high zoom fit. */
const CULL_MARGIN_MIN_WORLD = 48

/** True when two world rects share any area (touching edges count). */
export function rectsOverlap(a: WorldRect, b: WorldRect): boolean {
  return (
    a.x <= b.x + b.width &&
    b.x <= a.x + a.width &&
    a.y <= b.y + b.height &&
    b.y <= a.y + a.height
  )
}

/**
 * The world rect worth drawing for a camera and viewport: the visible rect
 * plus a margin that covers drop shadows, arrowheads and stroke overhang.
 */
export function cullRectFor(camera: Camera, viewport: Viewport): WorldRect {
  const visible = visibleWorldRect(camera, viewport)
  const margin = Math.max(CULL_MARGIN_PX / camera.zoom, CULL_MARGIN_MIN_WORLD)
  return {
    x: visible.x - margin,
    y: visible.y - margin,
    width: visible.width + margin * 2,
    height: visible.height + margin * 2,
  }
}

/** Grow a rect by `by` on every side. */
function inflate(rect: WorldRect, by: number): WorldRect {
  return {
    x: rect.x - by,
    y: rect.y - by,
    width: rect.width + by * 2,
    height: rect.height + by * 2,
  }
}

/**
 * True when a text element's label, laid out, reaches into the cull rect from
 * above. Text taller than its box runs on PAST the bottom edge (never above the
 * top, see `textOriginY`) and at most a glyph past the sides, so only an element
 * whose box sits wholly above the view can reach into it this way.
 */
function textReachesView(
  element: CanvasElement,
  cull: WorldRect,
  target: PersistentRenderTarget,
  look: CardLook | undefined,
): boolean {
  const text = element.text ?? ''
  if (text.length === 0) return false
  const side = element.style.fontSize * 2
  const box = textBox(element)
  if (
    box.x - side > cull.x + cull.width ||
    box.x + box.width + side < cull.x ||
    box.y > cull.y + cull.height
  ) {
    return false
  }
  const fontSpec = fontSpecOf(element.style)
  const layout = layoutElementText(
    element,
    (value, spec) => target.measureText(value, spec ?? fontSpec),
    look,
    target.textCaches,
  )
  return textOriginY(element, layout, look) + layout.height >= cull.y
}

/**
 * Whether a non-connector element can put any pixel inside the cull rect: its
 * box with stroke overhang (inflated to the circumscribed square when rotated,
 * so rotation can never hide a corner), or its label spilling past the box.
 */
function elementMayShow(
  element: CanvasElement,
  cull: WorldRect,
  target: PersistentRenderTarget,
  look: CardLook | undefined,
): boolean {
  let box: WorldRect = inflate(bounds(element), element.style.strokeWidth)
  if (element.rotation % 360 !== 0) {
    const half = Math.hypot(element.width, element.height) / 2
    const cx = element.x + element.width / 2
    const cy = element.y + element.height / 2
    box = inflate(
      { x: cx, y: cy, width: 0, height: 0 },
      half + element.style.strokeWidth,
    )
  }
  if (rectsOverlap(cull, box)) return true
  if (element.kind === 'table') return false
  return textReachesView(element, cull, target, look)
}

/**
 * Whether a connector can put any pixel inside the cull rect. The box is the
 * whole path, so a connector with both ends off-screen that crosses the view is
 * kept. A curve's control points are folded in when the path alone misses: they
 * bound the true curve, so a bow that the sampled path under-reports still
 * counts. The cull rect's margin covers the arrowhead and the stroke.
 */
function connectorMayShow(
  scene: Scene,
  element: CanvasElement,
  path: ReadonlyArray<Point> | null,
  cull: WorldRect,
): boolean {
  if (!path || path.length < 2) return false
  const box = connectorBounds(path)
  if (!box) return false
  const reach = inflate(box, element.style.strokeWidth + CONNECTOR_ARROW_SIZE)
  if (rectsOverlap(cull, reach)) return true
  const extra: Array<Point> = []
  const curve = connectorCurveOf(scene, element)
  if (curve) extra.push(curve.from, curve.c0, curve.c1, curve.to)
  const tail = connectorTailOf(scene, element)
  if (tail) extra.push(tail.join, tail.c0, tail.c1, tail.to)
  if (extra.length === 0) return false
  const hull = connectorBounds([...path, ...extra])
  return hull
    ? rectsOverlap(
        cull,
        inflate(hull, element.style.strokeWidth + CONNECTOR_ARROW_SIZE),
      )
    : false
}

const NO_EMPHASIZED_IDS: ReadonlySet<string> = new Set()

/**
 * Render only persisted scene content, with no interaction chrome.
 *
 * `zoom` is the camera zoom the scene is shown at; table cell text below
 * `TABLE_TEXT_MIN_SCREEN_PX` is skipped. Export leaves it at 1, so an export
 * always carries every cell's text.
 */
export function renderPersistentScene(
  target: PersistentRenderTarget,
  scene: Scene,
  theme: CanvasTheme,
  emphasizedIds: ReadonlySet<string> = NO_EMPHASIZED_IDS,
  layoutElementId?: string,
  hoveredId?: string | null,
  preparedConnectorPaths?: ReadonlyMap<string, ReadonlyArray<Point> | null>,
  textSelection?: { elementId: string; start: number; end: number } | null,
  diagramStyle: DiagramStyle = 'classic',
  flow?: FlowRender | null,
  roleLabels?: CardRoleLabels,
  zoom = 1,
  cull?: WorldRect,
): TextLayout | null {
  const look = cardLookOf(diagramStyle, theme, roleLabels)
  // Flow cues belong to the card look; `classic` never reads them.
  const activeFlow = look && flow ? flow : null
  const lit = activeFlow !== null && activeFlow.elements.size > 0
  let requestedLayout: TextLayout | null = null
  for (const element of scene.elements) {
    if (element.connector) {
      let preparedPath = preparedConnectorPaths?.has(element.id)
        ? preparedConnectorPaths.get(element.id)
        : undefined
      if (cull) {
        // Resolve the path once: it decides whether to draw, and is then
        // handed to `drawConnector` so it is not resolved a second time.
        if (preparedPath === undefined) {
          preparedPath = connectorPathOf(scene, element)
        }
        if (!connectorMayShow(scene, element, preparedPath, cull)) continue
      }
      const resting = look ? restingLine(element, scene, look.theme) : undefined
      if (!activeFlow || !look) {
        drawConnector(target, element, scene, preparedPath, look, resting)
        continue
      }
      const onPath = activeFlow.connectors.has(element.id)
      const faded = lit && !onPath
      const colors = flowColors(element, scene, look.theme)
      if (faded) target.beginFade(FLOW_FADE)
      const drawn = drawConnector(
        target,
        element,
        scene,
        preparedPath,
        look,
        lit && onPath
          ? { stroke: colors.line, strokeWidth: FLOW_LINE_WIDTH }
          : resting,
      )
      if (
        drawn &&
        activeFlow.dotPhase !== null &&
        (onPath || activeFlow.dotsAlways)
      ) {
        const path =
          preparedPath === undefined
            ? connectorPathOf(scene, element)
            : preparedPath
        const dot = path ? pointAlongPath(path, activeFlow.dotPhase) : null
        if (dot) {
          target.ellipse(dot.x, dot.y, FLOW_DOT_RADIUS, FLOW_DOT_RADIUS, {
            fill: colors.dot,
          })
        }
      }
      if (faded) target.endFade()
    }
  }
  for (const element of scene.elements) {
    if (element.connector) continue
    if (
      cull &&
      !(emphasizedIds.has(element.id) || hoveredId === element.id) &&
      !(
        layoutElementId !== undefined &&
        (layoutElementId === element.id ||
          layoutElementId.startsWith(`${element.id}:`))
      ) &&
      !elementMayShow(element, cull, target, look)
    ) {
      continue
    }
    const faded =
      activeFlow !== null && lit && !activeFlow.elements.has(element.id)
    if (faded) target.beginFade(FLOW_FADE)
    const layout = drawElement(
      target,
      element,
      theme,
      emphasizedIds.has(element.id) || hoveredId === element.id,
      textSelection?.elementId === element.id ? textSelection : null,
      look,
      element.kind === 'table' && layoutElementId?.startsWith(`${element.id}:`)
        ? layoutElementId.slice(element.id.length + 1)
        : undefined,
      zoom,
      cull,
    )
    if (faded) target.endFade()
    if (element.id === layoutElementId) requestedLayout = layout
  }
  return requestedLayout
}

/**
 * The colour a card-style connector is drawn in: its target's ramp line, then
 * its source's for a free target end, then slate.
 */
function connectorLineColour(
  connector: CanvasElement,
  scene: Scene,
  theme: CanvasTheme,
): string {
  const link = connector.connector
  const sourceId = link ? endpointElementId(link.source) : null
  const targetId = link ? endpointElementId(link.target) : null
  const source = sourceId ? scene.byId.get(sourceId) : undefined
  const target = targetId ? scene.byId.get(targetId) : undefined
  if (target) return cardRampLine(target, theme)
  if (source) return cardRampLine(source, theme)
  return cardSlateLine(theme)
}

/**
 * The resting paint of a card-style connector that still has the default
 * stroke. A legacy swatch stroke draws as its preset's line colour. Any other
 * changed stroke keeps its stored paint.
 */
function restingLine(
  connector: CanvasElement,
  scene: Scene,
  theme: CanvasTheme,
): { stroke: string; strokeWidth: number } | undefined {
  const stroke = connector.style.stroke
  if (stroke !== DEFAULT_ELEMENT_STYLE.stroke) {
    const legacy = LEGACY_STROKES.get(stroke)
    if (!legacy) return undefined
    return {
      stroke: presetRamp(legacy, theme).line,
      strokeWidth: connector.style.strokeWidth,
    }
  }
  return {
    stroke: connectorLineColour(connector, scene, theme),
    strokeWidth: CARD_EDGE_WIDTH,
  }
}

/**
 * Colours of a connector's lit line and its dot: both take the colour of the
 * shape the connector points at.
 */
function flowColors(
  connector: CanvasElement,
  scene: Scene,
  theme: CanvasTheme,
): { line: string; dot: string } {
  const line = connectorLineColour(connector, scene, theme)
  return { line, dot: line }
}

/**
 * Draw the whole board: clear, apply the camera, paint every element in
 * z-order, then paint the selection affordances in screen space.
 *
 * Full clear plus full redraw, as the plan's assumption records. The dirty
 * flag that decides WHEN this runs lives in `CanvasBoard.tsx`; this function
 * always draws everything it is asked to.
 *
 * The canvas is cleared to TRANSPARENT rather than filled with a board
 * colour: the surface colour and the dot grid are themed CSS backgrounds on
 * the elements BEHIND the canvas (`CanvasBoard.tsx`), which is how the board
 * follows light/dark mode without the renderer knowing anything about design
 * tokens, and how the grid costs nothing per frame. See `grid.ts`.
 */
export function drawScene(
  ctx: CanvasRenderingContext2D,
  scene: Scene,
  camera: Camera,
  viewport: Viewport,
  selection: RenderSelection,
  options: DrawOptions = {},
): void {
  const theme = options.theme ?? 'light'
  const diagramStyle = options.diagramStyle ?? 'classic'
  const look = cardLookOf(diagramStyle, theme, options.roleLabels)
  const ratio = viewport.devicePixelRatio > 0 ? viewport.devicePixelRatio : 1

  syncBackingStore(ctx, viewport)

  // Reset to the DPR base transform every frame. `setTransform` (not
  // `scale`) so a mid-frame throw last time cannot leave a compounding
  // scale behind.
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, viewport.width, viewport.height)

  ctx.save()
  // The camera transform, in the same order as `worldToScreen`:
  // screen = (world - camera) * zoom.
  ctx.scale(camera.zoom, camera.zoom)
  ctx.translate(-camera.x, -camera.y)

  const editing = selection.editing
  const assetAccess = options.assetAccess ?? null
  const target = new CanvasRenderTarget(ctx, (assetId) =>
    canvasAssetUrl(assetId, assetAccess),
  )
  // No fade or lit path while typing or marquee-selecting: the board has to
  // stay readable then. Path dots stop with the path; dots on
  // every connector (`flowDots: 'always'`) keep running.
  const quiet = Boolean(editing || selection.marquee)
  const flow: FlowRender | null = selection.flow
    ? {
        ...selection.flow,
        elements: quiet ? NO_EMPHASIZED_IDS : selection.flow.elements,
        connectors: quiet ? NO_EMPHASIZED_IDS : selection.flow.connectors,
        dotsAlways: options.flowDots === 'always',
      }
    : null

  // TWO PASSES, and the order is load-bearing rather than cosmetic.
  //
  // Every connector paints first, so connectors always sit BENEATH every
  // rectangle and text element — the way they do in FigJam, and without
  // needing a z-index convention that nobody can see and that a user's
  // bring-to-front would break. This is a deliberate departure from "paint in
  // z-order", which still governs everything within each pass.
  //
  // `hit-test.ts`'s `hitTest` runs its connector scan second for exactly this
  // reason: hit-testing has to agree with what the user can see, or clicking
  // a rectangle sometimes selects a connector drawn behind it. Change the
  // order in one place and the other must change too.
  const editingLayout = renderPersistentScene(
    target,
    scene,
    theme,
    selection.ids,
    editing?.elementId,
    selection.hoveredId,
    undefined,
    editing && editing.anchor !== undefined && editing.anchor !== editing.caret
      ? {
          elementId: editing.elementId,
          start: Math.min(editing.anchor, editing.caret),
          end: Math.max(editing.anchor, editing.caret),
        }
      : null,
    diagramStyle,
    flow,
    options.roleLabels,
    camera.zoom,
    options.cull === false ? undefined : cullRectFor(camera, viewport),
  )
  if (selection.draft) {
    // Never emphasized: a draft is never in `selection.ids` (it is not yet
    // in the scene at all) and is not a hover target.
    drawElement(target, selection.draft, theme, false, undefined, look)
  }

  if (editing?.caretVisible) {
    const element = scene.byId.get(editing.elementId)
    if (element) {
      drawCaret(ctx, element, editing.caret, camera, theme, editingLayout, look)
    }
  }

  ctx.restore()

  if (selection.draft?.kind === 'table' && selection.draft.table) {
    drawTableDraftLabel(ctx, selection.draft, camera, theme)
  }
  drawSelectionOverlay(ctx, scene, camera, selection, theme)
  drawHighlight(ctx, scene, camera, selection.highlight)
}
