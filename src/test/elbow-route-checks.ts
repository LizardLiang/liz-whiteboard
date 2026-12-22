// src/test/elbow-route-checks.ts
// The elbow routing invariant, as a checker the unit tests share.
//
// An elbow route must:
//   - be made of axis-aligned segments with no zero-length segment;
//   - never turn straight back on itself;
//   - leave the source along its face normal and enter the target against the
//     target's face normal, at the port point on the drawn outline;
//   - at a free end, start or end on the free point with a segment along one
//     of the four axis directions, at least one stub long;
//   - cross no padded obstacle, and no padded end box except its own end's
//     box on the first or last segment;
//   - end with a segment at least as long as the arrowhead.
//
// `elbowShortJogs` checks one more rule separately, because some tight
// layouts have no route without it: no short S-step, that is, no interior
// segment shorter than the minimum whose two neighbours run the same way.
//
// The checker shares no logic with the router: the segment-against-box test,
// the outline points and the stub geometry are written here again. Only the
// design constants (clearance, stub length, arrowhead size) come from the app.
import type { EndpointGeometry } from '@/lib/canvas-engine/connector-geometry'
import type { WorldRect } from '@/lib/canvas-engine/hit-test'
import type { Point } from '@/lib/canvas-engine/camera'
import type {
  CanvasElementKind,
  ConnectorAttach,
} from '@/lib/canvas-engine/scene'
import { CONNECTOR_ARROW_SIZE } from '@/lib/canvas-engine/render'
import {
  ELBOW_CLEARANCE,
  ELBOW_MIN_SEGMENT,
} from '@/lib/canvas-engine/connector-geometry'

const CLOSE = 1e-6

/** The stub: how far past the bounding-box face a route runs before it turns. */
const STUB = ELBOW_MIN_SEGMENT

interface Box {
  x0: number
  y0: number
  x1: number
  y1: number
}

function box(rect: WorldRect): Box {
  return {
    x0: rect.x - ELBOW_CLEARANCE,
    y0: rect.y - ELBOW_CLEARANCE,
    x1: rect.x + rect.width + ELBOW_CLEARANCE,
    y1: rect.y + rect.height + ELBOW_CLEARANCE,
  }
}

/** Does the open interval (lo, hi) of a box meet the closed span [a, b]? */
function spanMeets(a: number, b: number, lo: number, hi: number): boolean {
  if (a === b) return a > lo && a < hi
  return Math.max(Math.min(a, b), lo) < Math.min(Math.max(a, b), hi)
}

/** Does the axis-aligned segment a-b touch the open interior of `b0x`? */
function crossesInterior(a: Point, b: Point, b0x: Box): boolean {
  return (
    spanMeets(a.x, b.x, b0x.x0, b0x.x1) && spanMeets(a.y, b.y, b0x.y0, b0x.y1)
  )
}

/** Does `outer` hold all of `inner`? Shared edges count as held. */
export function holds(outer: WorldRect, inner: WorldRect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  )
}

function unit(a: Point, b: Point): Point {
  return { x: Math.sign(b.x - a.x), y: Math.sign(b.y - a.y) }
}

function near(a: Point, b: Point): boolean {
  return Math.abs(a.x - b.x) < CLOSE && Math.abs(a.y - b.y) < CLOSE
}

/** The rect an end occupies: its bounds, or a zero-size rect at a free point. */
export function endRect(end: EndpointGeometry): WorldRect {
  return 'point' in end
    ? { x: end.point.x, y: end.point.y, width: 0, height: 0 }
    : end.rect
}

/**
 * Is `p` inside or on the drawn outline of a shape of `kind` in `rect`? The
 * outlines: an inscribed ellipse; a diamond through the edge midpoints; a
 * triangle with its apex at the top-edge midpoint and its base on the bottom
 * edge; a rectangle with corner arcs of `radius`; any other kind is the rect.
 */
function onOrInside(
  rect: WorldRect,
  kind: CanvasElementKind | undefined,
  radius: number,
  p: Point,
): boolean {
  const slack = 1e-9
  const hx = rect.width / 2
  const hy = rect.height / 2
  const u = (p.x - (rect.x + hx)) / hx
  const v = (p.y - (rect.y + hy)) / hy
  if (kind === 'ellipse') return u * u + v * v <= 1 + slack
  if (kind === 'diamond') return Math.abs(u) + Math.abs(v) <= 1 + slack
  if (kind === 'triangle') {
    return v <= 1 + slack && Math.abs(u) <= (v + 1) / 2 + slack
  }
  const inRect =
    p.x >= rect.x - slack &&
    p.x <= rect.x + rect.width + slack &&
    p.y >= rect.y - slack &&
    p.y <= rect.y + rect.height + slack
  if (!inRect || kind !== 'rectangle') return inRect
  const r = Math.min(radius, hx, hy)
  if (!(r > 0)) return true
  // Inside a corner square, the point must lie within the corner arc.
  const cx = Math.min(Math.max(p.x, rect.x + r), rect.x + rect.width - r)
  const cy = Math.min(Math.max(p.y, rect.y + r), rect.y + rect.height - r)
  return Math.hypot(p.x - cx, p.y - cy) <= r + slack
}

/**
 * Where the ray from the rect's centre through `toward` leaves the drawn
 * outline, found by bisection on `onOrInside`.
 */
function outlinePoint(
  rect: WorldRect,
  kind: CanvasElementKind | undefined,
  radius: number,
  toward: Point,
): Point {
  const cx = rect.x + rect.width / 2
  const cy = rect.y + rect.height / 2
  const at = (t: number) => ({
    x: cx + (toward.x - cx) * t,
    y: cy + (toward.y - cy) * t,
  })
  if (onOrInside(rect, kind, radius, toward)) return toward
  let lo = 0
  let hi = 1
  for (let n = 0; n < 80; n += 1) {
    const mid = (lo + hi) / 2
    if (onOrInside(rect, kind, radius, at(mid))) lo = mid
    else hi = mid
  }
  return at(lo)
}

/** The face normal of a normalised attachment on the bounding box. */
function faceNormal(attach: ConnectorAttach): Point {
  if (attach.y <= 0) return { x: 0, y: -1 }
  if (attach.y >= 1) return { x: 0, y: 1 }
  if (attach.x <= 0) return { x: -1, y: 0 }
  return { x: 1, y: 0 }
}

const MIDPOINTS: ReadonlyArray<ConnectorAttach> = [
  { x: 0.5, y: 0 },
  { x: 1, y: 0.5 },
  { x: 0.5, y: 1 },
  { x: 0, y: 0.5 },
]

interface Port {
  point: Point
  normal: Point
  /** Where the stub ends: one stub past the bounding-box face. */
  tip: Point
}

/** The ports a route may start or end at on `end`. */
export function portsOf(end: EndpointGeometry): Array<Port> {
  if ('point' in end) {
    return MIDPOINTS.map((attach) => {
      const normal = faceNormal(attach)
      return {
        point: end.point,
        normal,
        tip: {
          x: end.point.x + normal.x * STUB,
          y: end.point.y + normal.y * STUB,
        },
      }
    })
  }
  const { rect } = end
  const attaches = end.attach ? [end.attach] : MIDPOINTS
  return attaches.map((attach) => {
    const point = outlinePoint(rect, end.shape, end.cornerRadius ?? 0, {
      x: rect.x + rect.width * attach.x,
      y: rect.y + rect.height * attach.y,
    })
    const normal = faceNormal(attach)
    const tip =
      normal.x !== 0
        ? {
            x: normal.x > 0 ? rect.x + rect.width + STUB : rect.x - STUB,
            y: point.y,
          }
        : {
            x: point.x,
            y: normal.y > 0 ? rect.y + rect.height + STUB : rect.y - STUB,
          }
    return { point, normal, tip }
  })
}

/**
 * True when every port of `end` has a stub that runs through the padded box
 * of one of `blockers`: no route can leave or reach this end clean.
 */
export function everyPortBlocked(
  end: EndpointGeometry,
  blockers: ReadonlyArray<WorldRect>,
): boolean {
  const boxes = blockers.map(box)
  return portsOf(end).every((port) =>
    boxes.some((b) => crossesInterior(port.point, port.tip, b)),
  )
}

/** Indexes of the `obstacles` whose padded box the path runs through. */
export function elbowCrossings(
  path: ReadonlyArray<Point>,
  obstacles: ReadonlyArray<WorldRect>,
): Array<number> {
  const crossed: Array<number> = []
  obstacles.forEach((rect, i) => {
    const b = box(rect)
    for (let k = 0; k + 1 < path.length; k += 1) {
      if (crossesInterior(path[k], path[k + 1], b)) {
        crossed.push(i)
        return
      }
    }
  })
  return crossed
}

/**
 * Every rule `path` breaks, as readable strings; empty when it keeps them all.
 * `obstacles` are the unpadded rects of every element the line must avoid:
 * not the ends, not a container of either end, and not an element inside a
 * rect end.
 */
export function elbowViolations(
  path: ReadonlyArray<Point> | null,
  source: EndpointGeometry,
  target: EndpointGeometry,
  obstacles: ReadonlyArray<WorldRect>,
): Array<string> {
  if (!path) return ['no path']
  const problems: Array<string> = []
  if (path.length < 2) return ['fewer than two points']
  const last = path.length - 2

  for (let k = 0; k <= last; k += 1) {
    const a = path[k]
    const b = path[k + 1]
    if (a.x !== b.x && a.y !== b.y) problems.push(`segment ${k} is diagonal`)
    if (a.x === b.x && a.y === b.y) problems.push(`segment ${k} has no length`)
    if (k > 0) {
      const before = unit(path[k - 1], a)
      const now = unit(a, b)
      if (before.x === -now.x && before.y === -now.y) {
        problems.push(`segment ${k} turns straight back`)
      }
    }
  }

  const sourceBox =
    'point' in source || holds(source.rect, endRect(target))
      ? null
      : box(source.rect)
  const targetBox =
    'point' in target || holds(target.rect, endRect(source))
      ? null
      : box(target.rect)
  const boxes: Array<{
    name: string
    box: Box
    own: 'source' | 'target' | null
  }> = obstacles.map((rect, i) => ({
    name: `obstacle ${i}`,
    box: box(rect),
    own: null,
  }))
  if (sourceBox) boxes.push({ name: 'source', box: sourceBox, own: 'source' })
  if (targetBox) boxes.push({ name: 'target', box: targetBox, own: 'target' })
  for (let k = 0; k <= last; k += 1) {
    for (const entry of boxes) {
      if (!crossesInterior(path[k], path[k + 1], entry.box)) continue
      if (entry.own === 'source' && k === 0) continue
      if (entry.own === 'target' && k === last) continue
      problems.push(`segment ${k} enters ${entry.name}`)
    }
  }

  const ends: Array<['source' | 'target', EndpointGeometry]> = [
    ['source', source],
    ['target', target],
  ]
  for (const [which, end] of ends) {
    const at = which === 'source' ? path[0] : path[path.length - 1]
    const next = which === 'source' ? path[1] : path[path.length - 2]
    const away = unit(at, next)
    const length = Math.abs(next.x - at.x) + Math.abs(next.y - at.y)
    if ('point' in end) {
      if (!near(at, end.point))
        problems.push(`does not reach the free ${which}`)
      if (Math.abs(away.x) + Math.abs(away.y) !== 1) {
        problems.push(`the free ${which} stub is not along an axis`)
      }
      if (length < STUB) {
        problems.push(
          `the free ${which} stub ${length} is shorter than ${STUB}`,
        )
      }
      continue
    }
    const ok = portsOf(end).some(
      (port) =>
        near(port.point, at) &&
        port.normal.x === away.x &&
        port.normal.y === away.y,
    )
    if (!ok) {
      problems.push(
        which === 'source'
          ? 'does not leave the source square to a face'
          : 'does not enter the target square to a face',
      )
    }
  }

  const tail = path[path.length - 1]
  const beforeTail = path[path.length - 2]
  const tailLength =
    Math.abs(tail.x - beforeTail.x) + Math.abs(tail.y - beforeTail.y)
  if (tailLength < CONNECTOR_ARROW_SIZE) {
    problems.push(`last segment ${tailLength} is shorter than the arrowhead`)
  }
  return problems
}

/**
 * Every short S-step in `path`, as readable strings; empty when it has none.
 * A short S-step is an interior segment (neither the first nor the last)
 * shorter than `minimum` whose two neighbouring segments run the same way.
 */
export function elbowShortJogs(
  path: ReadonlyArray<Point> | null,
  minimum: number,
): Array<string> {
  if (!path) return []
  const problems: Array<string> = []
  for (let k = 1; k + 2 < path.length; k += 1) {
    const a = path[k]
    const b = path[k + 1]
    const length = Math.abs(b.x - a.x) + Math.abs(b.y - a.y)
    if (length >= minimum) continue
    const before = unit(path[k - 1], a)
    const after = unit(b, path[k + 2])
    if (before.x === after.x && before.y === after.y) {
      problems.push(`segment ${k} is a ${length.toFixed(2)} jog`)
    }
  }
  return problems
}
