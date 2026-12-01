// src/lib/canvas-engine/connector-geometry.ts
// Where a connector's line actually runs (canvas quick-create-handles
// tactical plan, Wave 2, step 5).
//
// Nothing here is stored. A connector's path is recomputed from its two
// endpoint elements' CURRENT bounds every time it is drawn or hit-tested,
// which is what makes it follow a move or a resize with no edit of its own —
// and what makes a collaborator's drag correct on every other client for
// free. A stored path would be one more thing to keep in sync and one more
// thing to go stale.
//
// WORLD SPACE THROUGHOUT. This module never sees a `Camera` and never
// converts anything to screen pixels. W1 and W3 in this repo were both the
// same bug — a second, divergent transform written at a call site — and the
// structural answer is that geometry modules do not know screens exist.
//
// All three routings return a POLYLINE from `connectorPath`, including
// `curved`, which is sampled here. One output shape means the arrowhead, the
// hit-test and the bounds have a single implementation instead of three, and a
// sampled curve hit-tests correctly where a control-point curve would need its
// own root-finding.
//
// What gets DRAWN is not that sample. `connectorCurve` hands the renderer the
// cubic's own control points, because the sample count is fixed in world space
// and its chords therefore lengthen on screen as the camera zooms in — a
// `curved` connector visibly turned into a 24-sided polygon under
// magnification. Two answers to "where does this line run", but only one
// derivation: the polyline is sampled FROM the curve, never derived beside it.
//
// A `straight` connector that arrives at a rect or rounded-rect face at a
// shallow angle bends over its last stretch: a straight segment from the
// source to a tangent point P, then a circular arc that ends at the tip and
// meets the face at `ARROW_MIN_INCIDENCE`. The straight part leaves the source
// along the tangent to that circle, so the line turns once and in one
// direction, like a J. `connectorTail` hands the renderer the segment and the
// arc as one cubic, and the polyline is the straight part plus a sample of
// the same cubic.
//
// Pure module: no React, no DOM, no database, no canvas context.

import { isOutlinedShapeKind } from './scene'
import { routeOrthogonal } from './elbow-router'
import type { RouteBox, RouteCause, RoutePort } from './elbow-router'
import type { Point } from './camera'
import type { WorldRect } from './hit-test'
import type {
  CanvasConnectorRouting,
  CanvasElementKind,
  ConnectorAnchor,
  ConnectorAttach,
} from './scene'

/**
 * One end of a connector, as GEOMETRY — the caller has already resolved an
 * attached endpoint's element into its live bounds.
 *
 * This module never sees a `Scene`, so it cannot do that lookup itself; that
 * is `hit-test.ts`'s `connectorPathOf`, which is the single place the whole
 * app converts a stored connector into a drawable path.
 *
 * `anchor` may be absent on a rect end — connectors predating anchoring carry
 * none — and each end falls back independently to a centre-derived border
 * point rather than the pair being all-or-nothing.
 */
export type EndpointGeometry =
  | {
      rect: WorldRect
      shape?: CanvasElementKind
      /** The rounded-rectangle corner radius as drawn (`effectiveCornerRadius`); absent means sharp. */
      cornerRadius?: number
      attach?: ConnectorAttach
    }
  | { point: Point }

/** An end that stands on an element's rect, as opposed to a free point. */
type RectEnd = Extract<EndpointGeometry, { rect: WorldRect }>

/** True for a free end — one that names no element and carries its own point. */
function isFree(end: EndpointGeometry): end is { point: Point } {
  return 'point' in end
}

/**
 * Where an end "is", before the other end is known.
 *
 * A free end is its point; an anchored end is its edge midpoint; an unanchored
 * rect falls back to its centre, which is exactly what the original
 * centre-to-centre derivation used.
 */
function referencePoint(end: EndpointGeometry): Point {
  if (isFree(end)) return end.point
  return end.attach ? landing(end, end.attach) : rectCentre(end.rect)
}

/** The stored bounding-box attachment, clipped to the end's drawn outline. */
function landing(end: RectEnd, attach: ConnectorAttach): Point {
  return clipToOutline(
    end.rect,
    end.shape,
    attachPoint(end.rect, attach),
    end.cornerRadius,
  )
}

/** Where an end actually meets the line, given where the other end is. */
function resolveEnd(end: EndpointGeometry, other: Point): Point {
  if (isFree(end)) return end.point
  if (end.attach) return landing(end, end.attach)
  const centre = rectCentre(end.rect)
  return clipToOutline(
    end.rect,
    end.shape,
    borderPoint(end.rect, { x: other.x - centre.x, y: other.y - centre.y }),
    end.cornerRadius,
  )
}

/**
 * The direction an elbow or curve should LEAVE an end travelling: straight OUT
 * of the face it stands on, for EVERY end that stands on a face at all.
 *
 * A rect end has an edge whether or not anyone attached it to one. An
 * unattached end still lands somewhere on the border, and the side it landed
 * on is recovered by projecting that landing point back onto the nearest edge.
 *
 * The dominant axis of the offset between the ends — which is what this used
 * for an unattached rect — DISAGREES with the landing side as soon as the rect
 * stops being square. `borderPoint` compares the rect's half-extents against
 * the offset, not the offset against itself, so a 200x40 box with its partner
 * 100 right and 60 down is exited through the BOTTOM face while the dominant
 * axis is still x. The line then set off sideways out of a face it was
 * standing on, and the head arrived grazing the far one — an arrowhead nearly
 * parallel to the face it points at does not read as an arrow.
 *
 * A free end has no edge at all, so its direction is still derived from the
 * other end — snapped to the dominant axis, because an elbow must stay
 * orthogonal and a diagonal stub would break that.
 */
function departureNormal(
  end: EndpointGeometry,
  self: Point,
  other: Point,
): Point {
  if (!isFree(end)) {
    // For a shaped end `self` is the outline-clipped point, which sits inside
    // the bbox, so `nearestAttach` picks the NEAREST bbox face — not
    // necessarily the face the centre ray crossed (a 200x100 diamond aimed at
    // (200,80) clips to (162.5,68.75), whose nearest face is the bottom). That
    // is acceptable: every bbox-face normal points outward from the ellipse,
    // diamond and triangle outlines alike. It is also the function a DROP uses
    // to choose a side, so a dropped end and a derived one agree on the face.
    return anchorNormal(attachSide(end.attach ?? nearestAttach(end.rect, self)))
  }
  const dx = self.x - other.x
  const dy = self.y - other.y
  if (dx === 0 && dy === 0) return { x: 1, y: 0 }
  return Math.abs(dx) >= Math.abs(dy)
    ? { x: Math.sign(dx) || 1, y: 0 }
    : { x: 0, y: Math.sign(dy) || 1 }
}

/**
 * True when the pair still takes the ORIGINAL centre-to-centre derivation:
 * two rect ends, neither anchored. Every other combination is resolved
 * per-end, so the legacy path — including its overlap-inversion null — is
 * preserved exactly for the connectors that predate all of this.
 */
function isLegacyPair(
  source: EndpointGeometry,
  target: EndpointGeometry,
): boolean {
  return !isFree(source) && !isFree(target) && !source.attach && !target.attach
}

/** Segments a `curved` connector is sampled into. 24 is smooth at 2x zoom. */
const CURVE_SAMPLES = 24

/**
 * How far a curve's control points are pushed off the endpoints, as a
 * fraction of the endpoint separation, and the range that fraction is held
 * to. Without the minimum, two adjacent elements get a curve
 * indistinguishable from a straight line; without the maximum, two far-apart
 * elements get a wild S-bend that leaves the screen.
 */
const CURVE_TENSION = 0.4
const CURVE_TENSION_MIN = 24
const CURVE_TENSION_MAX = 240

/**
 * The share of the CHORD a control handle may take, whatever the rules above
 * work out to — the guard that stops a short connector tying itself in a knot.
 *
 * `CURVE_TENSION_MIN` is an absolute length, so on a chord shorter than twice
 * it the two handles are each pushed further than the endpoints are apart and
 * they cross straight over one another. Two facing shapes 39 apart got 24-unit
 * handles: the source's reached past the target and the target's reached back
 * past the source, and the cubic between them looped, doubled back and looped
 * again — measured at 186 degrees of total turning where a connector that
 * reads as one sweep turns through well under 90.
 *
 * At half the chord the handles meet at worst and never trade places, which is
 * the exact condition for the curve to stay a single sweep.
 *
 * This binds ONLY below 48 world units of separation, since above that
 * `CURVE_TENSION_MIN` has already stopped binding and `distance * 0.4` is
 * under half by construction. Every connector longer than that draws the same
 * curve it always did, to the last floating-point bit.
 */
const CURVE_TENSION_CHORD_SHARE = 0.5

/**
 * The widest bow a stored `curvature` is allowed to describe: the curve's
 * middle may sit at most this many CHORD LENGTHS off the straight line.
 *
 * 2 is deliberately generous — a drag cannot realistically exceed it, because
 * the pointer has to physically be that far off the line — so this is not a
 * limit a user meets. It exists for the values a drag never produced: a row
 * hand-edited in SQL, a seed script, a future importer. Without it such a row
 * renders as a loop leaving the viewport in every direction, and the only way
 * back is to find a grip that is itself off-screen.
 */
export const CURVATURE_LIMIT = 2

/**
 * How far the sampled MIDPOINT of a cubic moves when BOTH of its control
 * points are pushed the same distance in the same direction.
 *
 * Not a tuning knob — it is the cubic itself. At t = 0.5 the Bernstein weights
 * are 1/8, 3/8, 3/8, 1/8, so shifting both middle terms by `d` shifts the
 * point by (3/8 + 3/8)·d. Written down because the alternative is a magic
 * 1.333 at the one call site and a later reader with no way to check it.
 */
const MIDPOINT_PER_CONTROL_OFFSET = 0.75

/**
 * Angle between one arrowhead barb and the shaft it sweeps back from, in
 * radians — so the head's full included angle is twice this.
 *
 * 45° (90° included) is a hand-drawn angle, not a printer's one. A narrow
 * head reads as a machine-drawn vector arrow; splaying the barbs out to a
 * near-right angle is what makes the open chevron read as a marker doodle,
 * which is the register the rest of this board is drawn in.
 *
 * Stored as an angle rather than as the old half-width-over-length ratio
 * because `arrowHead` now holds the BARB LENGTH fixed and rotates the barbs.
 * Widening a ratio would have lengthened the barbs at the same time, so the
 * head would have grown as it opened instead of just opening.
 */
const ARROW_HALF_ANGLE = Math.PI / 4

/**
 * The shallowest angle, in radians, a straight connector's tail makes with the
 * face it lands on.
 *
 * A barb sits `ARROW_HALF_ANGLE` off the shaft, so a head arriving shallower
 * than that lays its face-side barb flat along the border or inside the shape,
 * where the outline stroke covers it and the chevron reads as one line. 15°
 * past the half-angle holds that barb visibly off the border.
 */
const ARROW_MIN_INCIDENCE = ARROW_HALF_ANGLE + Math.PI / 12

/** The arc length, in world units, of the tail that bends into a face. */
const TAIL_LENGTH = 36

/** The largest share of the connector's length the bent tail's arc may take. */
const TAIL_MAX_SHARE = 0.4

/** The largest turn, in radians, from the straight part into the arrival. */
const TAIL_MAX_TURN = Math.PI / 2

/** Radius refinements `tailOf` runs per fit. It halves the radius up to twice this many times. */
const TAIL_FIT_STEPS = 8

/** Segments the tail is sampled into for the polyline. */
const TAIL_SAMPLES = 12

/**
 * How far an elbow or curve pushes straight out of an anchored edge before it
 * is allowed to turn, in world units.
 *
 * Without it an anchored elbow turns the instant it leaves the border, which
 * reads as the line clipping the corner of its own element rather than
 * departing from it.
 */
const ANCHOR_STUB = 24

export function rectCentre(rect: WorldRect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
}

/** The midpoint of one of a rect's four edges — where an anchored line meets it. */
export function anchorPoint(rect: WorldRect, anchor: ConnectorAnchor): Point {
  switch (anchor) {
    case 'top':
      return { x: rect.x + rect.width / 2, y: rect.y }
    case 'right':
      return { x: rect.x + rect.width, y: rect.y + rect.height / 2 }
    case 'bottom':
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height }
    case 'left':
      return { x: rect.x, y: rect.y + rect.height / 2 }
  }
}

/** The world point a normalised border attachment resolves to. */
export function attachPoint(rect: WorldRect, attach: ConnectorAttach): Point {
  return {
    x: rect.x + rect.width * attach.x,
    y: rect.y + rect.height * attach.y,
  }
}

/**
 * Which EDGE a normalised attachment lies on.
 *
 * Needed because an elbow and a curve leave perpendicular to the border, and a
 * continuous position carries no side of its own. Corners belong to whichever
 * edge the point is exactly on; the ordering below makes that deterministic
 * rather than depending on floating-point luck.
 */
export function attachSide(attach: ConnectorAttach): ConnectorAnchor {
  if (attach.y <= 0) return 'top'
  if (attach.y >= 1) return 'bottom'
  if (attach.x <= 0) return 'left'
  return 'right'
}

/** The four edge midpoints, as attachments — what a creation handle produces. */
export const ANCHOR_ATTACH: Readonly<Record<ConnectorAnchor, ConnectorAttach>> =
  {
    top: { x: 0.5, y: 0 },
    right: { x: 1, y: 0.5 },
    bottom: { x: 0.5, y: 1 },
    left: { x: 0, y: 0.5 },
  }

/**
 * The point ON `rect`'s border nearest `toward`, normalised.
 *
 * This is what makes an end attachable ANYWHERE along an edge rather than only
 * at the four midpoints: the drop point is projected onto the closest border,
 * so the line meets the shape exactly where it was let go. A point inside the
 * rect is pushed out to whichever edge it is closest to, which is what a user
 * dropping in the middle of a shape means.
 */
export function nearestAttach(rect: WorldRect, toward: Point): ConnectorAttach {
  // Guard a degenerate box before dividing — a connector's own 1x1 placeholder
  // is never an attach target, but a zero-size element would divide by zero.
  const width = rect.width || 1
  const height = rect.height || 1
  const fx = Math.min(1, Math.max(0, (toward.x - rect.x) / width))
  const fy = Math.min(1, Math.max(0, (toward.y - rect.y) / height))

  // Distance to each edge in NORMALISED space, so a wide flat box does not
  // always snap to its long edge purely because it is longer.
  const toLeft = fx
  const toRight = 1 - fx
  const toTop = fy
  const toBottom = 1 - fy
  const nearest = Math.min(toLeft, toRight, toTop, toBottom)

  if (nearest === toLeft) return { x: 0, y: fy }
  if (nearest === toRight) return { x: 1, y: fy }
  if (nearest === toTop) return { x: fx, y: 0 }
  return { x: fx, y: 1 }
}

/** The unit vector pointing straight OUT of an anchored edge. */
export function anchorNormal(anchor: ConnectorAnchor): Point {
  switch (anchor) {
    case 'top':
      return { x: 0, y: -1 }
    case 'right':
      return { x: 1, y: 0 }
    case 'bottom':
      return { x: 0, y: 1 }
    case 'left':
      return { x: -1, y: 0 }
  }
}

/**
 * The side of `rect` whose edge midpoint sits closest to `toward`.
 *
 * This is how the TARGET end of a new connector picks its side: the element it
 * is joining is anchored on whichever face is nearest the end it is coming
 * from, which is the side a person would have drawn it to. Ties resolve in
 * `ANCHORS` order, which only matters for a point exactly equidistant from
 * two faces — any choice there looks the same.
 */
export function nearestAnchor(rect: WorldRect, toward: Point): ConnectorAnchor {
  let best: ConnectorAnchor = 'top'
  let bestDistance = Number.POSITIVE_INFINITY
  for (const anchor of ANCHORS) {
    const point = anchorPoint(rect, anchor)
    const distance = Math.hypot(point.x - toward.x, point.y - toward.y)
    if (distance < bestDistance) {
      bestDistance = distance
      best = anchor
    }
  }
  return best
}

const ANCHORS: ReadonlyArray<ConnectorAnchor> = [
  'top',
  'right',
  'bottom',
  'left',
]

/** Drop consecutive duplicate points — a zero-length segment gives the arrowhead no direction. */
function compact(points: Array<Point>): Array<Point> {
  return points.filter(
    (point, i) =>
      i === 0 || point.x !== points[i - 1].x || point.y !== points[i - 1].y,
  )
}

/**
 * Pull a point on a rect's border in toward the shape's DRAWN outline, along
 * the ray from the rect centre through that point.
 *
 * The outlines match `render.ts` tracing and the containment tests in
 * `hit-test.ts`: an ellipse inscribed in the rect, a diamond through the four
 * edge midpoints, a triangle with its apex at the top-edge midpoint and its
 * base along the bottom edge, and a rectangle whose corners are arcs of
 * `cornerRadius` (the effective radius the renderer and hit-test use).
 *
 * A rectangle, text, group or absent kind is the rect itself, and so is a
 * rectangle point on the straight part of an edge: the SAME point object is
 * returned, so plain rectangle connectors do not move. Only a point inside a
 * rounded corner's square is moved, onto the arc.
 *
 * The ellipse, diamond and triangle outlines are convex around the centre, so
 * the ray crosses each exactly once. Solved in normalised coordinates (centre
 * at the origin, each half-extent 1) so a wide and a tall shape take the same
 * arithmetic.
 */
export function clipToOutline(
  rect: WorldRect,
  shape: CanvasElementKind | undefined,
  point: Point,
  cornerRadius = 0,
): Point {
  if (shape === 'rectangle')
    return clipToRoundedCorner(rect, cornerRadius, point)
  if (shape === undefined || !isOutlinedShapeKind(shape)) return point
  const rx = rect.width / 2
  const ry = rect.height / 2
  if (rx <= 0 || ry <= 0) return point
  const cx = rect.x + rx
  const cy = rect.y + ry
  const u = (point.x - cx) / rx
  const v = (point.y - cy) / ry
  if (u === 0 && v === 0) return point

  let scale: number
  if (shape === 'ellipse') {
    scale = 1 / Math.hypot(u, v)
  } else if (shape === 'diamond') {
    scale = 1 / (Math.abs(u) + Math.abs(v))
  } else {
    // Triangle: edges |u| = (v + 1) / 2 (apex at v = -1) and the base v = 1.
    // Each constraint t * k <= c bounds the ray; the tightest positive one wins.
    scale = Number.POSITIVE_INFINITY
    const left = u - v / 2
    const right = -u - v / 2
    if (left > 0) scale = Math.min(scale, 0.5 / left)
    if (right > 0) scale = Math.min(scale, 0.5 / right)
    if (v > 0) scale = Math.min(scale, 1 / v)
    if (!Number.isFinite(scale)) return point
  }
  return { x: cx + u * scale * rx, y: cy + v * scale * ry }
}

/**
 * Pull a rect-border point that lies in a rounded corner's square onto the
 * corner arc, along the ray from the rect centre.
 *
 * The corner test is the one `roundedRectContainsPoint` uses: how far the
 * point lies into each corner region. Zero on either axis means the straight
 * part of an edge, which returns `point` untouched.
 */
function clipToRoundedCorner(
  rect: WorldRect,
  cornerRadius: number,
  point: Point,
): Point {
  const radius = Math.min(cornerRadius, rect.width / 2, rect.height / 2)
  if (!(radius > 0)) return point
  const left = rect.x + radius
  const right = rect.x + rect.width - radius
  const top = rect.y + radius
  const bottom = rect.y + rect.height - radius
  const dx = Math.max(left - point.x, point.x - right, 0)
  const dy = Math.max(top - point.y, point.y - bottom, 0)
  if (dx === 0 || dy === 0) return point

  // The arc's centre is one radius in from the corner the point is in.
  const kx = point.x < left ? left : right
  const ky = point.y < top ? top : bottom
  const cx = rect.x + rect.width / 2
  const cy = rect.y + rect.height / 2
  const ux = point.x - cx
  const uy = point.y - cy
  const fx = cx - kx
  const fy = cy - ky
  // |f + t*u|^2 = radius^2, taking the larger root: the exit from the shape.
  const a = ux * ux + uy * uy
  if (a === 0) return point
  const b = fx * ux + fy * uy
  const disc = b * b - a * (fx * fx + fy * fy - radius * radius)
  if (disc < 0) return point
  const t = Math.min(1, (-b + Math.sqrt(disc)) / a)
  return { x: cx + ux * t, y: cy + uy * t }
}

/**
 * Where a ray leaving `rect`'s centre in direction `d` crosses the rect's
 * border.
 *
 * Solved analytically rather than by stepping: for an axis-aligned rect the
 * exit is at the SMALLER of the two axis scale factors, because that is the
 * border the ray reaches first. A zero component means the ray is parallel to
 * that pair of edges and can never cross them, which is why it yields
 * Infinity rather than a division guard at the call site.
 */
export function borderPoint(rect: WorldRect, d: Point): Point {
  const centre = rectCentre(rect)
  const halfWidth = rect.width / 2
  const halfHeight = rect.height / 2
  const scaleX =
    d.x === 0 ? Number.POSITIVE_INFINITY : halfWidth / Math.abs(d.x)
  const scaleY =
    d.y === 0 ? Number.POSITIVE_INFINITY : halfHeight / Math.abs(d.y)
  const scale = Math.min(scaleX, scaleY)
  // Both infinite means `d` is the zero vector — the caller has already
  // rejected that case (see `endpoints`), but returning the centre is the
  // only non-NaN answer if one ever reaches here.
  if (!Number.isFinite(scale)) return centre
  return { x: centre.x + d.x * scale, y: centre.y + d.y * scale }
}

/**
 * The attachment on `rect`'s border along the ray from its centre toward
 * `toward`. Routed through `nearestAttach` so float rounding in `borderPoint`
 * cannot leave the value outside [0, 1] or off the face the ray hit.
 */
export function radialAttach(rect: WorldRect, toward: Point): ConnectorAttach {
  const centre = rectCentre(rect)
  return nearestAttach(
    rect,
    borderPoint(rect, { x: toward.x - centre.x, y: toward.y - centre.y }),
  )
}

/**
 * The two points a straight connector runs between, or null when there is no
 * sensible line to draw.
 *
 * Each end is resolved against where the OTHER end is, so a half-anchored or
 * part-free connector still describes ONE line rather than two ends each
 * aiming somewhere different.
 *
 * Null is returned for the degenerate cases, and all of them are reachable by
 * ordinary use: two ends landing on the same point, and — for the legacy
 * centre-to-centre pair only — rects overlapping so far that each border point
 * lies past the other, which would render the segment inside-out. Drawing
 * nothing is the honest answer; the connector reappears the moment either end
 * moves.
 */
export function endpoints(
  source: EndpointGeometry,
  target: EndpointGeometry,
): { from: Point; to: Point } | null {
  if (isLegacyPair(source, target)) {
    // Unchanged from before anchoring and free ends existed. Kept verbatim
    // rather than folded into the general path below: this is what every
    // pre-existing connector still takes, and its overlap-inversion null is a
    // behaviour a "resolve each end against the other" variant quietly loses.
    const a = rectCentre((source as RectEnd).rect)
    const b = rectCentre((target as RectEnd).rect)
    const dx = b.x - a.x
    const dy = b.y - a.y
    if (dx === 0 && dy === 0) return null

    const src = source as RectEnd
    const tgt = target as RectEnd
    const from = clipToOutline(
      src.rect,
      src.shape,
      borderPoint(src.rect, { x: dx, y: dy }),
      src.cornerRadius,
    )
    const to = clipToOutline(
      tgt.rect,
      tgt.shape,
      borderPoint(tgt.rect, { x: -dx, y: -dy }),
      tgt.cornerRadius,
    )
    const forward = (to.x - from.x) * dx + (to.y - from.y) * dy
    if (forward <= 0) return null
    return { from, to }
  }

  const from = resolveEnd(source, referencePoint(target))
  const to = resolveEnd(target, referencePoint(source))
  if (from.x === to.x && from.y === to.y) return null
  return { from, to }
}

/**
 * Padding, in world units, round every box an elbow route avoids: half of
 * `ANCHOR_STUB`, so every stub tip sits outside its own end's padded box.
 */
export const ELBOW_CLEARANCE = ANCHOR_STUB / 2

/** What one 90-degree turn costs an elbow route, in world units of length. */
export const ELBOW_BEND_COST = 40

/**
 * The shortest interior segment, in world units, an elbow route takes without
 * an extra cost: `ANCHOR_STUB`, the length of a stub.
 */
export const ELBOW_MIN_SEGMENT = ANCHOR_STUB

/**
 * What one interior segment shorter than `ELBOW_MIN_SEGMENT` adds to the cost
 * of an elbow route, in world units of length: ten bends. A route with a
 * short sideways step wins only when every route without one costs more than
 * this much extra length and bends.
 */
export const ELBOW_SHORT_SEGMENT_COST = 400

/** How far the first search region reaches past the two ends, in world units. */
export const ELBOW_REGION_MARGIN = 120

/** How far the search region reaches on the second try, in world units. */
export const ELBOW_REGION_WIDENED = 600

/**
 * What a route pays, in world units of length, for each shape it enters when
 * no route avoids every shape. A route that crosses one shape fewer wins
 * unless its extra length and bends cost more than this, which needs a detour
 * longer than 5000 world units.
 */
export const ELBOW_SOFT_COST = 5000

/** The rect an end occupies: its bounds, or a zero-size rect at a free point. */
export function endArea(end: EndpointGeometry): WorldRect {
  return isFree(end)
    ? { x: end.point.x, y: end.point.y, width: 0, height: 0 }
    : end.rect
}

function padded(rect: WorldRect, margin: number): RouteBox {
  return {
    x0: rect.x - margin,
    y0: rect.y - margin,
    x1: rect.x + rect.width + margin,
    y1: rect.y + rect.height + margin,
  }
}

/** Does `outer` contain all of `inner`? Shared edges count as contained. */
export function rectContainsRect(outer: WorldRect, inner: WorldRect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  )
}

/** The box round both ends, grown by `margin`. */
function regionAround(
  source: EndpointGeometry,
  target: EndpointGeometry,
  margin: number,
): RouteBox {
  const a = endArea(source)
  const b = endArea(target)
  return {
    x0: Math.min(a.x, b.x) - margin,
    y0: Math.min(a.y, b.y) - margin,
    x1: Math.max(a.x + a.width, b.x + b.width) + margin,
    y1: Math.max(a.y + a.height, b.y + b.height) + margin,
  }
}

/**
 * The widest area an elbow route between these ends can use. Only elements
 * whose rects meet this area can change the route.
 */
export function elbowSearchRegion(
  source: EndpointGeometry,
  target: EndpointGeometry,
): WorldRect {
  const box = regionAround(source, target, ELBOW_REGION_WIDENED)
  return {
    x: box.x0,
    y: box.y0,
    width: box.x1 - box.x0,
    height: box.y1 - box.y0,
  }
}

/**
 * Where a route may start or end on one end. An anchored end has one port at
 * its attachment. An unanchored rect end has one port at each face midpoint,
 * and the router picks the cheapest. A free end has one port per direction,
 * each with an `ANCHOR_STUB` stub, so the arrowhead always sits on a segment
 * at least that long. On a rect end the stub tip sits `ANCHOR_STUB` past the
 * face of the bounding box, so it clears the end's padded box for every shape
 * kind.
 */
function routePorts(end: EndpointGeometry, ownBox: number): Array<RoutePort> {
  const faces = Object.values(ANCHOR_ATTACH)
  if (isFree(end)) {
    const { point } = end
    return faces.map((attach) => {
      const normal = anchorNormal(attachSide(attach))
      return {
        point,
        stub: {
          x: point.x + normal.x * ANCHOR_STUB,
          y: point.y + normal.y * ANCHOR_STUB,
        },
        normal,
        ownBox: -1,
      }
    })
  }
  const { rect } = end
  const attaches = end.attach ? [end.attach] : faces
  return attaches.map((attach) => {
    const point = landing(end, attach)
    const normal = anchorNormal(attachSide(attach))
    const stub =
      normal.x > 0
        ? { x: rect.x + rect.width + ANCHOR_STUB, y: point.y }
        : normal.x < 0
          ? { x: rect.x - ANCHOR_STUB, y: point.y }
          : normal.y > 0
            ? { x: point.x, y: rect.y + rect.height + ANCHOR_STUB }
            : { x: point.x, y: rect.y - ANCHOR_STUB }
    return { point, stub, normal, ownBox }
  })
}

/**
 * Why an elbow has no clean route:
 *   - ends-overlap: the two end rects overlap;
 *   - the router's causes (`RouteCause`) of the last clean search.
 */
export type ElbowCause = 'ends-overlap' | Exclude<RouteCause, 'found'>

/**
 * What an elbow connector draws:
 *   - clean: the route enters no obstacle and no end box except through its
 *     own stub;
 *   - crossing: no clean route exists, and this route crosses the fewest
 *     obstacles it can (`ELBOW_SOFT_COST` per obstacle entered) and keeps
 *     clear of the rest;
 *   - plain: the plain elbow (`elbowPath`), which ignores every obstacle:
 *     for overlapping ends, and when the crossing search fails too.
 * `cause` is null for a clean route. For a crossing route it is why the clean
 * search failed. For a plain route it is 'ends-overlap' when the end rects
 * overlap (no search runs), else why the crossing search failed.
 * The path is frozen: the route cache and the scene memo share it.
 */
export interface ElbowPlan {
  path: ReadonlyArray<Point> | null
  kind: 'clean' | 'crossing' | 'plain'
  cause: ElbowCause | null
}

/**
 * What an elbow connector between these ends draws among `obstacles`.
 *
 * The steps, each search cached (`cachedSearch`):
 *   1. Overlapping end rects: the plain elbow at once.
 *   2. Clean search in the ends' bounding box grown by `ELBOW_REGION_MARGIN`
 *      (the corridor), with the obstacles that meet it.
 *   3. When step 2 finds the target unreachable or no route, a clean search in
 *      the box grown by `ELBOW_REGION_WIDENED`. It is skipped when every
 *      obstacle that meets the widened box lies inside the corridor: then the
 *      corridor's border is free, every widened route can be moved onto it,
 *      and the widened search cannot succeed where step 2 failed. Steps 2 and
 *      3 end the plan with a 'clean' route when one exists.
 *   4. A soft search in the widened box: obstacles cost `ELBOW_SOFT_COST` to
 *      enter instead of blocking. When that grid is over the router's size
 *      cap, the soft search runs in the corridor with only the obstacles that
 *      meet the corridor. A route confined to the corridor cannot touch an
 *      obstacle outside it, so dropping those obstacles loses no crossing.
 *   5. When the soft search fails too: the plain elbow.
 */
export function planElbow(
  source: EndpointGeometry,
  target: EndpointGeometry,
  obstacles: ReadonlyArray<WorldRect>,
): ElbowPlan {
  if (!isFree(source) && !isFree(target)) {
    const a = source.rect
    const b = target.rect
    const overlap =
      a.x < b.x + b.width &&
      a.x + a.width > b.x &&
      a.y < b.y + b.height &&
      a.y + a.height > b.y
    if (overlap) {
      return {
        path: plainPath(source, target),
        kind: 'plain',
        cause: 'ends-overlap',
      }
    }
  }
  const corridor = regionAround(source, target, ELBOW_REGION_MARGIN)
  const near = obstaclesMeeting(obstacles, corridor)
  const narrow = cachedSearch(STAGE_NARROW, source, target, near)
  if (narrow.status === 'route') {
    return { path: narrow.path, kind: 'clean', cause: null }
  }
  let cause: ElbowCause = narrow.cause
  const wide = regionAround(source, target, ELBOW_REGION_WIDENED)
  const around = obstaclesMeeting(obstacles, wide)
  if (
    (cause === 'unreachable' || cause === 'no-route') &&
    !around.every((rect) => boxHolds(corridor, padded(rect, ELBOW_CLEARANCE)))
  ) {
    const widened = cachedSearch(STAGE_WIDE, source, target, around)
    if (widened.status === 'route') {
      return { path: widened.path, kind: 'clean', cause: null }
    }
    cause = widened.cause
  }
  let soft = cachedSearch(STAGE_SOFT_WIDE, source, target, around)
  if (soft.status === 'none' && soft.cause === 'grid-cap') {
    soft = cachedSearch(STAGE_SOFT_CORRIDOR, source, target, near)
  }
  if (soft.status === 'route') {
    return { path: soft.path, kind: 'crossing', cause }
  }
  return { path: plainPath(source, target), kind: 'plain', cause: soft.cause }
}

/**
 * The plain elbow as a frozen path of new points. `elbowPath` can return the
 * free end's own point object, which belongs to the scene and must not be
 * frozen.
 */
function plainPath(
  source: EndpointGeometry,
  target: EndpointGeometry,
): ReadonlyArray<Point> | null {
  const path = elbowPath(source, target)
  return path ? frozen(path.map((point) => ({ x: point.x, y: point.y }))) : null
}

/**
 * An elbow route that enters no obstacle and no end rect except through its
 * own stub, or null (`planElbow` with kind 'clean'). The result is shared
 * with the route cache and frozen.
 */
export function routeElbow(
  source: EndpointGeometry,
  target: EndpointGeometry,
  obstacles: ReadonlyArray<WorldRect>,
): ReadonlyArray<Point> | null {
  const plan = planElbow(source, target, obstacles)
  return plan.kind === 'clean' ? plan.path : null
}

function boxHolds(outer: RouteBox, inner: RouteBox): boolean {
  return (
    inner.x0 >= outer.x0 &&
    inner.y0 >= outer.y0 &&
    inner.x1 <= outer.x1 &&
    inner.y1 <= outer.y1
  )
}

/** The obstacles whose padded rect meets `region`. */
function obstaclesMeeting(
  obstacles: ReadonlyArray<WorldRect>,
  region: RouteBox,
): Array<WorldRect> {
  const out: Array<WorldRect> = []
  for (const rect of obstacles) {
    if (
      rect.x - ELBOW_CLEARANCE < region.x1 &&
      rect.x + rect.width + ELBOW_CLEARANCE > region.x0 &&
      rect.y - ELBOW_CLEARANCE < region.y1 &&
      rect.y + rect.height + ELBOW_CLEARANCE > region.y0
    ) {
      out.push(rect)
    }
  }
  return out
}

// ── route cache ─────────────────────────────────────────────────────────────
//
// Each search result is cached under its whole input: the stage, both ends
// and every obstacle rect it saw, written as one Float64Array. The map key is
// a 32-bit FNV-1a hash of that array. A lookup compares the stored array with
// the new one number by number, so two inputs that share a hash never share a
// result. The map is kept in least-recently-used order: a hit moves its
// bucket to the end, and the oldest buckets are dropped while the cache holds
// more than ROUTE_CACHE_LIMIT entries or more than ROUTE_CACHE_BYTES of input
// arrays and paths.

const STAGE_NARROW = 1
const STAGE_WIDE = 2
const STAGE_SOFT_WIDE = 3
const STAGE_SOFT_CORRIDOR = 4

/** Search margin and soft mode of each stage. */
const STAGES: Record<number, { margin: number; soft: boolean }> = {
  [STAGE_NARROW]: { margin: ELBOW_REGION_MARGIN, soft: false },
  [STAGE_WIDE]: { margin: ELBOW_REGION_WIDENED, soft: false },
  [STAGE_SOFT_WIDE]: { margin: ELBOW_REGION_WIDENED, soft: true },
  [STAGE_SOFT_CORRIDOR]: { margin: ELBOW_REGION_MARGIN, soft: true },
}

/** A cached search result: a route, or the cause there is none. */
type SearchResult =
  | { status: 'route'; path: ReadonlyArray<Point> }
  | { status: 'none'; cause: Exclude<RouteCause, 'found'> }

interface CacheEntry {
  input: Float64Array
  result: SearchResult
  bytes: number
}

/** Cache entries kept before the least recently used are dropped. */
const ROUTE_CACHE_LIMIT = 4096

/** Bytes of input arrays and paths kept before the least recently used are dropped. */
const ROUTE_CACHE_BYTES = 8 * 1024 * 1024

const routeCache = new Map<number, Array<CacheEntry>>()
let cacheEntries = 0
let cacheBytes = 0

/** Numbers each end takes in a cache input. */
const END_WIDTH = 9

/** A number for each shape kind, assigned on first sight. */
const shapeCodes = new Map<string, number>()

function shapeCode(shape: string | undefined): number {
  if (shape === undefined) return 0
  let code = shapeCodes.get(shape)
  if (code === undefined) {
    code = shapeCodes.size + 1
    shapeCodes.set(shape, code)
  }
  return code
}

function writeEnd(
  input: Float64Array,
  at: number,
  end: EndpointGeometry,
): void {
  if (isFree(end)) {
    input.set([0, end.point.x, end.point.y, 0, 0, 0, 0, -1, -1], at)
    return
  }
  const { rect, attach } = end
  input.set(
    [
      1,
      rect.x,
      rect.y,
      rect.width,
      rect.height,
      shapeCode(end.shape),
      end.cornerRadius ?? 0,
      attach ? attach.x : -1,
      attach ? attach.y : -1,
    ],
    at,
  )
}

function cacheInput(
  stage: number,
  source: EndpointGeometry,
  target: EndpointGeometry,
  obstacles: ReadonlyArray<WorldRect>,
): Float64Array {
  const input = new Float64Array(1 + 2 * END_WIDTH + 4 * obstacles.length)
  input[0] = stage
  writeEnd(input, 1, source)
  writeEnd(input, 1 + END_WIDTH, target)
  let at = 1 + 2 * END_WIDTH
  for (const rect of obstacles) {
    input[at] = rect.x
    input[at + 1] = rect.y
    input[at + 2] = rect.width
    input[at + 3] = rect.height
    at += 4
  }
  return input
}

/** 32-bit FNV-1a over the bytes of `input`, two 32-bit words per number. */
function hashInput(input: Float64Array): number {
  const words = new Uint32Array(
    input.buffer,
    input.byteOffset,
    input.length * 2,
  )
  let hash = 0x811c9dc5
  for (const word of words) hash = Math.imul(hash ^ word, 0x01000193)
  return hash >>> 0
}

function sameInput(a: Float64Array, b: Float64Array): boolean {
  if (a.length !== b.length) return false
  for (let k = 0; k < a.length; k += 1) if (a[k] !== b[k]) return false
  return true
}

function cacheGet(hash: number, input: Float64Array): SearchResult | undefined {
  const bucket = routeCache.get(hash)
  const entry = bucket?.find((candidate) => sameInput(candidate.input, input))
  if (!bucket || !entry) return undefined
  routeCache.delete(hash)
  routeCache.set(hash, bucket)
  return entry.result
}

function cachePut(
  hash: number,
  input: Float64Array,
  result: SearchResult,
): void {
  const bytes =
    input.byteLength +
    64 +
    (result.status === 'route' ? result.path.length * 32 : 0)
  const bucket = routeCache.get(hash)
  if (bucket) {
    routeCache.delete(hash)
    bucket.push({ input, result, bytes })
    routeCache.set(hash, bucket)
  } else {
    routeCache.set(hash, [{ input, result, bytes }])
  }
  cacheEntries += 1
  cacheBytes += bytes
  while (
    (cacheEntries > ROUTE_CACHE_LIMIT || cacheBytes > ROUTE_CACHE_BYTES) &&
    routeCache.size > 0
  ) {
    const oldest = routeCache.keys().next().value as number
    for (const entry of routeCache.get(oldest)!) {
      cacheEntries -= 1
      cacheBytes -= entry.bytes
    }
    routeCache.delete(oldest)
  }
}

/** A route made read-only: the cache shares it with every caller. */
function frozen(path: Array<Point>): ReadonlyArray<Point> {
  for (const point of path) Object.freeze(point)
  return Object.freeze(path)
}

/** One search of `planElbow`, from the cache when its whole input was seen before. */
function cachedSearch(
  stage: number,
  source: EndpointGeometry,
  target: EndpointGeometry,
  obstacles: ReadonlyArray<WorldRect>,
): SearchResult {
  const input = cacheInput(stage, source, target, obstacles)
  const hash = hashInput(input)
  const cached = cacheGet(hash, input)
  if (cached) return cached
  const { margin, soft } = STAGES[stage]
  const outcome = searchOutcome(source, target, obstacles, margin, {
    soft,
    shortSegmentCost: ELBOW_SHORT_SEGMENT_COST,
  })
  const result: SearchResult =
    outcome.path && outcome.path.length >= 2
      ? { status: 'route', path: frozen(outcome.path) }
      : {
          status: 'none',
          cause: outcome.cause === 'found' ? 'no-route' : outcome.cause,
        }
  cachePut(hash, input, result)
  return result
}

/**
 * One uncached router search between the two ends, in the box round both ends
 * grown by `margin`, in which every obstacle blocks. The same search
 * `planElbow` runs (through its cache) for its clean stages, given here for
 * tests that compare against other settings. `shortSegmentCost` is
 * the extra cost of an interior segment shorter than `ELBOW_MIN_SEGMENT`;
 * Infinity forbids such segments.
 */
export function searchElbow(
  source: EndpointGeometry,
  target: EndpointGeometry,
  obstacles: ReadonlyArray<WorldRect>,
  margin: number,
  shortSegmentCost: number = ELBOW_SHORT_SEGMENT_COST,
): Array<Point> | null {
  const { path } = searchOutcome(source, target, obstacles, margin, {
    soft: false,
    shortSegmentCost,
  })
  return path && path.length >= 2 ? path : null
}

function searchOutcome(
  source: EndpointGeometry,
  target: EndpointGeometry,
  obstacles: ReadonlyArray<WorldRect>,
  margin: number,
  options: { soft: boolean; shortSegmentCost: number },
) {
  const boxes: Array<RouteBox> = obstacles.map((rect) =>
    padded(rect, ELBOW_CLEARANCE),
  )
  const sourceBox = isFree(source)
    ? -1
    : boxes.push(padded(source.rect, ELBOW_CLEARANCE)) - 1
  const targetBox = isFree(target)
    ? -1
    : boxes.push(padded(target.rect, ELBOW_CLEARANCE)) - 1
  return routeOrthogonal({
    sources: routePorts(source, sourceBox),
    targets: routePorts(target, targetBox),
    boxes,
    region: regionAround(source, target, margin),
    bendCost: ELBOW_BEND_COST,
    minSegment: ELBOW_MIN_SEGMENT,
    shortSegmentCost: options.shortSegmentCost,
    ...(options.soft ? { softCost: ELBOW_SOFT_COST } : {}),
  })
}

/**
 * A right-angled path that ignores every other element: what an elbow draws
 * for two overlapping ends, or when neither the clean nor the crossing search
 * of `planElbow` finds a route.
 *
 * With any anchored or free end, it leaves each end along that end's departure
 * direction, runs an `ANCHOR_STUB` clear before turning, and stays orthogonal
 * throughout. The stub is what keeps the first bend off the corner of the
 * shape it just left; for a free end it simply gives the line somewhere to go
 * before it turns.
 *
 * The legacy pair — two unanchored rects — keeps its original dominant-axis
 * derivation below, turning at the midpoint of the GAP between the two facing
 * edges so the bend sits in the space between the elements.
 */
function elbowPath(
  source: EndpointGeometry,
  target: EndpointGeometry,
): Array<Point> | null {
  if (!isLegacyPair(source, target)) {
    const ends = endpoints(source, target)
    if (!ends) return null
    const n0 = departureNormal(source, ends.from, ends.to)
    const n1 = departureNormal(target, ends.to, ends.from)
    const p0 = {
      x: ends.from.x + n0.x * ANCHOR_STUB,
      y: ends.from.y + n0.y * ANCHOR_STUB,
    }
    const p1 = {
      x: ends.to.x + n1.x * ANCHOR_STUB,
      y: ends.to.y + n1.y * ANCHOR_STUB,
    }
    // Turn on the axis the SOURCE left by: a line departing sideways travels
    // sideways first. Orthogonal throughout, and square-on at both ends.
    const middle =
      n0.x !== 0
        ? [
            { x: (p0.x + p1.x) / 2, y: p0.y },
            { x: (p0.x + p1.x) / 2, y: p1.y },
          ]
        : [
            { x: p0.x, y: (p0.y + p1.y) / 2 },
            { x: p1.x, y: (p0.y + p1.y) / 2 },
          ]
    const path = compact([ends.from, p0, ...middle, p1, ends.to])
    return path.length >= 2 ? path : null
  }

  const sourceEnd = source as RectEnd
  const targetEnd = target as RectEnd
  const sourceRect = sourceEnd.rect
  const targetRect = targetEnd.rect
  const a = rectCentre(sourceRect)
  const b = rectCentre(targetRect)
  const dx = b.x - a.x
  const dy = b.y - a.y
  if (dx === 0 && dy === 0) return null

  if (Math.abs(dx) >= Math.abs(dy)) {
    const fromX = dx >= 0 ? sourceRect.x + sourceRect.width : sourceRect.x
    const toX = dx >= 0 ? targetRect.x : targetRect.x + targetRect.width
    // Clipping slides each end along its own horizontal (the ray from the
    // centre is horizontal), so the path stays orthogonal.
    const from = clipToOutline(sourceRect, sourceEnd.shape, {
      x: fromX,
      y: a.y,
    })
    const to = clipToOutline(targetRect, targetEnd.shape, { x: toX, y: b.y })
    if (from.y === to.y) return [from, to]
    const midX = (from.x + to.x) / 2
    return [from, { x: midX, y: from.y }, { x: midX, y: to.y }, to]
  }

  const fromY = dy >= 0 ? sourceRect.y + sourceRect.height : sourceRect.y
  const toY = dy >= 0 ? targetRect.y : targetRect.y + targetRect.height
  const from = clipToOutline(sourceRect, sourceEnd.shape, { x: a.x, y: fromY })
  const to = clipToOutline(targetRect, targetEnd.shape, { x: b.x, y: toY })
  if (from.x === to.x) return [from, to]
  const midY = (from.y + to.y) / 2
  return [from, { x: from.x, y: midY }, { x: to.x, y: midY }, to]
}

/**
 * The unit vector a curvature is measured along: the LEFT-hand side of the
 * source -> target direction AS SEEN ON SCREEN.
 *
 * `(dy, -dx)` and not `(-dy, dx)` because the canvas y axis points DOWN. For a
 * connector running left to right this yields `(0, -1)` — up the screen, which
 * is the side a person walking that direction would call their left. Getting
 * this backwards is invisible in a unit test that only checks magnitude and
 * shows up as every stored bow flipping the day someone "fixes" the sign, so
 * the whole convention is pinned here and read from nowhere else.
 *
 * Null for a zero-length chord: there is no side of a line that has no
 * direction. `endpoints` already rejects that case, so no caller reaches it
 * today, but returning null is the only non-NaN answer if one ever does.
 */
function chordNormal(from: Point, to: Point): Point | null {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const length = Math.hypot(dx, dy)
  if (length === 0) return null
  return { x: dy / length, y: -dx / length }
}

/**
 * A stored curvature, held to `CURVATURE_LIMIT` and to being a number at all.
 *
 * NaN maps to 0 rather than to a clamp bound: every arithmetic path into a
 * curvature divides by a chord length, and a chord of zero yields NaN, which
 * would otherwise propagate into both control points and delete the entire
 * `ctx.stroke()` — the connector would vanish rather than merely go flat. Zero
 * is the honest fallback, because zero is exactly "no hand-applied bow".
 */
export function clampCurvature(curvature: number): number {
  if (!Number.isFinite(curvature)) return 0
  return Math.min(CURVATURE_LIMIT, Math.max(-CURVATURE_LIMIT, curvature))
}

/** One cubic bezier point at parameter `t`. */
function bezierAt(
  p0: Point,
  c0: Point,
  c1: Point,
  p1: Point,
  t: number,
): Point {
  const u = 1 - t
  const a = u * u * u
  const b = 3 * u * u * t
  const c = 3 * u * t * t
  const d = t * t * t
  return {
    x: a * p0.x + b * c0.x + c * c1.x + d * p1.x,
    y: a * p0.y + b * c0.y + c * c1.y + d * p1.y,
  }
}

/**
 * `control` with its component ALONG the chord held inside the chord itself,
 * and its perpendicular component left exactly as it was.
 *
 * This is what stops a bowed curve drawing a CUSP — the line shooting
 * backwards past its own endpoint, curling round it and coming back, which is
 * what a `curved` connector with a free or unanchored end did at every
 * non-zero curvature. `departureNormal` points such an end AWAY from the other
 * end, so its control point starts up to `CURVE_TENSION_MAX` BEHIND the
 * endpoint along the chord. On its own that only reads as a short departure
 * stub; add the perpendicular bow on top and the cubic reverses direction into
 * a visible loop.
 *
 * Holding both control points inside `[0, chord]` is not a heuristic that
 * happens to look better — it is exactly the condition that makes the cubic's
 * along-chord derivative non-negative for the whole curve. That derivative is
 * the quadratic bezier through `(a0, a1 - a0, chord - a1)`, which is AFFINE in
 * `a0` and `a1`, so its minimum over the square `[0, chord]^2` sits at one of
 * the four corners, and all four evaluate to a non-negative multiple of
 * `chord`. No reversal is therefore possible at any curvature, for any
 * endpoint pair.
 *
 * Both ends are measured from `from` along the same axis, which is the same
 * condition as "`c1` is within `chord` of `to`, measured backwards" — one
 * projection instead of two, and one fewer sign to get wrong.
 *
 * The PERPENDICULAR component is deliberately untouched: it is the component a
 * curvature is defined as, so holding it back would bow the line by less than
 * the drag asked for and the bend grip would slide out from under the pointer.
 */
function holdAlongChord(
  control: Point,
  from: Point,
  axis: Point,
  chord: number,
): Point {
  const along = (control.x - from.x) * axis.x + (control.y - from.y) * axis.y
  const held = Math.min(chord, Math.max(0, along))
  // Returned unchanged — and byte-identical, not merely equal to within an
  // epsilon — whenever the control point was already inside the chord, which
  // is every connector whose ends both depart towards each other. Only the
  // ends that depart backwards pay anything here.
  if (held === along) return control
  return {
    x: control.x + axis.x * (held - along),
    y: control.y + axis.y * (held - along),
  }
}

/**
 * A `curved` connector as the CUBIC it is — the four points, not a sample of
 * the line through them.
 *
 * Exported (via `connectorCurve`) so the renderer can hand these straight to
 * `bezierCurveTo`. A connector used to be DRAWN by walking its 24-segment
 * sample, and a 24-sided polygon is what it looked like: the sample count is
 * fixed in WORLD space, so every chord in it grows on screen as the camera
 * zooms in and the corners come out. Stroking the curve itself is exact at any
 * magnification, and costs one path command instead of twenty-four.
 *
 * The arithmetic below is unchanged. Only the LEGACY dominant-axis branch is
 * gone: it pushed both control points along whichever axis separated the two
 * centres, which is not necessarily the axis either end is standing on — see
 * `departureNormal`, which now answers that per end for an unattached rect as
 * well as an attached one. On a square pair the two rules already agreed, so
 * this changes nothing there; on a wide or tall one it is the difference
 * between leaving the face and skimming it.
 *
 * `curvature` is the user's own bow, applied ON TOP of the departure push —
 * see `CanvasConnector.curvature`. It pushes BOTH control points along the
 * chord normal, which keeps the bow symmetric. Bending by moving ONE control
 * point would swing that end's departure as it bent, so an anchored end would
 * visibly peel off its own edge as the user dragged.
 */
export interface ConnectorCurve {
  /** Where the line leaves the source, on its border. */
  from: Point
  /** Control point for the source end. */
  c0: Point
  /** Control point for the target end. */
  c1: Point
  /** Where the line meets the target, on its border. */
  to: Point
}

function curveOf(
  source: EndpointGeometry,
  target: EndpointGeometry,
  curvature = 0,
): ConnectorCurve | null {
  const ends = endpoints(source, target)
  if (!ends) return null

  const distance = Math.hypot(ends.to.x - ends.from.x, ends.to.y - ends.from.y)
  const tension = Math.min(
    CURVE_TENSION_MAX,
    Math.max(CURVE_TENSION_MIN, distance * CURVE_TENSION),
    distance * CURVE_TENSION_CHORD_SHARE,
  )

  const n0 = departureNormal(source, ends.from, ends.to)
  const n1 = departureNormal(target, ends.to, ends.from)
  let c0: Point = {
    x: ends.from.x + n0.x * tension,
    y: ends.from.y + n0.y * tension,
  }
  let c1: Point = {
    x: ends.to.x + n1.x * tension,
    y: ends.to.y + n1.y * tension,
  }

  // Guarded on `!== 0` rather than added unconditionally, so an un-bowed
  // connector's control points are the SAME floating-point values they were
  // before curvature existed — not "the same to within an epsilon". Every
  // connector already stored carries no curvature, and the guarantee those
  // rows need is that they redraw pixel-identically, which an unconditional
  // `+ 0 * n.x` weakens for no gain.
  const bend = clampCurvature(curvature)
  const normal = bend === 0 ? null : chordNormal(ends.from, ends.to)
  if (normal) {
    const chord = Math.hypot(ends.to.x - ends.from.x, ends.to.y - ends.from.y)
    // Divide, don't guess: `bend * chord` is where the user wants the MIDPOINT,
    // and a control-point offset only moves the midpoint by
    // `MIDPOINT_PER_CONTROL_OFFSET` of itself. Offsetting the controls by the
    // midpoint distance directly would bow the line to only three quarters of
    // the drag, which reads as the grip sliding out from under the pointer.
    const offset = (bend * chord) / MIDPOINT_PER_CONTROL_OFFSET
    c0 = { x: c0.x + normal.x * offset, y: c0.y + normal.y * offset }
    c1 = { x: c1.x + normal.x * offset, y: c1.y + normal.y * offset }

    // ...and only then hold each control point inside the chord, which is what
    // keeps the bow from folding the curve into a cusp around an endpoint —
    // see `holdAlongChord`. Applied INSIDE this guard on purpose: an un-bowed
    // curve with a backwards-departing end does step backwards out of that
    // end, and that stub is what every already-stored connector draws today.
    // Holding it back unconditionally would look tidier and would change the
    // picture for rows nobody edited, so the stub stays and only a bow — which
    // is always a deliberate, current edit — is held.
    //
    // The chord direction is rotated back out of the normal rather than
    // derived a second time: `chordNormal` is `(dy, -dx) / L`, so `(-n.y, n.x)`
    // is `(dx, dy) / L`. Two derivations of the same axis is how W1 and W3 both
    // started.
    const axis = { x: -normal.y, y: normal.x }
    c0 = holdAlongChord(c0, ends.from, axis, chord)
    c1 = holdAlongChord(c1, ends.from, axis, chord)
  }

  return { from: ends.from, c0, c1, to: ends.to }
}

/**
 * The direction a curve is travelling as it ARRIVES at its target — the exact
 * tangent of a curve or a bent tail, which is what the arrowhead is oriented along.
 *
 * `to - c1`, not the last sampled chord. On an un-bowed curve `c1` sits on the
 * target face's outward normal, so this is that normal reversed to
 * floating-point exactness and the head points straight INTO the face it lands
 * on. The final sampled chord only approaches that as the sample count rises,
 * and at 14px of barb the difference shows on a tight curve.
 *
 * Not normalised — `arrowHead` normalises whatever it is handed.
 */
export function curveEndDirection(
  curve: Pick<ConnectorCurve, 'c1' | 'to'>,
): Point {
  return { x: curve.to.x - curve.c1.x, y: curve.to.y - curve.c1.y }
}

/**
 * The curve a connector is STROKED along, or null when it has none — anything
 * but `curved` routing, or a pair with no sensible line between them.
 *
 * The routing gate lives here rather than at the call site for the same reason
 * `connectorPath` accepts a curvature for every routing: one function that
 * answers "what does this connector look like" beats a branch repeated at
 * every renderer.
 */
export function connectorCurve(
  source: EndpointGeometry | null | undefined,
  target: EndpointGeometry | null | undefined,
  routing: CanvasConnectorRouting,
  curvature?: number,
): ConnectorCurve | null {
  if (!source || !target || routing !== 'curved') return null
  return curveOf(source, target, curvature)
}

/**
 * The same curve, flattened — what hit-testing, bounds, the bend grip and the
 * arrowhead read. No longer what gets drawn; see `curveOf`.
 */
function curvedPath(
  source: EndpointGeometry,
  target: EndpointGeometry,
  curvature = 0,
): Array<Point> | null {
  const curve = curveOf(source, target, curvature)
  if (!curve) return null

  const points: Array<Point> = []
  for (let i = 0; i <= CURVE_SAMPLES; i += 1) {
    points.push(
      bezierAt(curve.from, curve.c0, curve.c1, curve.to, i / CURVE_SAMPLES),
    )
  }
  return points
}

/**
 * The point on a path that the BEND GRIP sits on, or null when there is none.
 *
 * The sample at t = 0.5 — deliberately NOT `pathMidpoint`, which measures by
 * arc length. The two coincide on a symmetric curve and drift apart on an
 * asymmetric one, and this one has to be the t = 0.5 point because that is
 * what `curvature` is defined against: anything else would make the grip lag
 * behind the pointer during a drag, by a distance that changes with the bow.
 *
 * `curvedPath` samples uniformly in `t` over `CURVE_SAMPLES + 1` points, so
 * for a curve the middle index IS t = 0.5. The even-length branch exists
 * because nothing in the type stops a caller handing this a four-point elbow;
 * interpolating is a truthful answer rather than an off-by-one silently
 * favouring one half.
 */
export function bendMidpoint(
  points: ReadonlyArray<Point> | null | undefined,
): Point | null {
  if (!points || points.length < 2) return null
  const middle = (points.length - 1) / 2
  const lower = Math.floor(middle)
  const upper = Math.ceil(middle)
  if (lower === upper) return points[lower]
  return {
    x: (points[lower].x + points[upper].x) / 2,
    y: (points[lower].y + points[upper].y) / 2,
  }
}

/**
 * The curvature that puts a `curved` connector's bend point exactly under
 * `toward`, or null when the pair has no curve to bend.
 *
 * The INVERSE of what `curvedPath` does with a curvature, and it exists so the
 * drag has one: `use-canvas-input` must not carry its own copy of the
 * perpendicular-distance-over-chord-length arithmetic, for the same
 * export-what-you-draw reason `connectorEndpointRects` is exported rather than
 * re-derived at the press site.
 *
 * Measured against the UN-BOWED path's own bend point rather than against the
 * chord, which is what makes the answer round-trip: feeding the result back
 * into `connectorPath` lands the bend point on `toward` to floating-point
 * precision. Measuring from the chord instead would be off by whatever bow the
 * routing already had, and an anchored connector would jump the instant it was
 * grabbed.
 *
 * Stateless — recomputed from the CURRENT pointer every frame, never
 * accumulated from the last one. Same rationale as `resize`'s `startBounds`:
 * a per-frame delta would compound its own clamp.
 */
export function curvatureForPoint(
  source: EndpointGeometry | null | undefined,
  target: EndpointGeometry | null | undefined,
  toward: Point,
): number | null {
  if (!source || !target) return null
  const ends = endpoints(source, target)
  if (!ends) return null
  const normal = chordNormal(ends.from, ends.to)
  if (!normal) return null
  const chord = Math.hypot(ends.to.x - ends.from.x, ends.to.y - ends.from.y)
  const base = bendMidpoint(curvedPath(source, target))
  if (!base) return null
  const along = (point: Point): number =>
    (point.x - ends.from.x) * normal.x + (point.y - ends.from.y) * normal.y
  return clampCurvature((along(toward) - along(base)) / chord)
}

/**
 * A bent `straight` connector: the straight segment `from` -> `join`, then the
 * cubic `join`, `c0`, `c1`, `to`, which approximates a circular arc. `join` is
 * the tangent point of that circle and `c0` lies on the straight line, so the
 * two parts meet tangent. `c1` lies on the arrival tangent, so the cubic
 * arrives at `to` at `ARROW_MIN_INCIDENCE` to the face.
 */
export interface ConnectorTail {
  /** Where the line leaves the source. */
  from: Point
  /** Where the straight part ends and the cubic begins. */
  join: Point
  /** First control point, on the straight line. */
  c0: Point
  /** Second control point, on the arrival tangent. */
  c1: Point
  /** Where the line meets the target. */
  to: Point
}

/**
 * The unit normal pointing INTO a rect or rounded rect from the border point
 * `tip`: the radial normal on a corner arc, the face normal elsewhere.
 */
function inwardNormal(end: RectEnd, tip: Point): Point {
  const { rect } = end
  const radius = Math.min(
    end.cornerRadius ?? 0,
    rect.width / 2,
    rect.height / 2,
  )
  if (radius > 0) {
    const left = rect.x + radius
    const right = rect.x + rect.width - radius
    const top = rect.y + radius
    const bottom = rect.y + rect.height - radius
    const dx = Math.max(left - tip.x, tip.x - right, 0)
    const dy = Math.max(top - tip.y, tip.y - bottom, 0)
    if (dx > 0 && dy > 0) {
      const kx = tip.x < left ? left : right
      const ky = tip.y < top ? top : bottom
      const length = Math.hypot(tip.x - kx, tip.y - ky)
      return { x: (kx - tip.x) / length, y: (ky - tip.y) / length }
    }
  }
  const toLeft = Math.abs(tip.x - rect.x)
  const toRight = Math.abs(tip.x - (rect.x + rect.width))
  const toTop = Math.abs(tip.y - rect.y)
  const toBottom = Math.abs(tip.y - (rect.y + rect.height))
  const nearest = Math.min(toLeft, toRight, toTop, toBottom)
  if (nearest === toLeft) return { x: 1, y: 0 }
  if (nearest === toRight) return { x: -1, y: 0 }
  if (nearest === toTop) return { x: 0, y: 1 }
  return { x: 0, y: -1 }
}

/**
 * The bent tail of the straight line `from` -> `to` into `target`, or null
 * when the line stays straight.
 *
 * A diamond, ellipse or triangle end keeps its line straight, because its
 * bounding-box normal differs from its outline's. A free end has no face. The
 * line bends only when it heads into the face at less than
 * `ARROW_MIN_INCIDENCE`.
 *
 * The tail is a circle of radius R through `to` whose tangent there is the
 * arrival direction `a`, centred on the side of `a` the source lies on. The
 * straight part is the tangent from `from` to that circle whose centre is on
 * the same side, so the line turns toward the face once and never back. R is
 * fitted so the arc is about `TAIL_LENGTH` long, capped at `TAIL_MAX_SHARE` of
 * the connector, and halved while `from` is too close to the circle for a
 * tangent that turns less than `TAIL_MAX_TURN`.
 */
function tailOf(
  target: EndpointGeometry,
  from: Point,
  to: Point,
): ConnectorTail | null {
  if (isFree(target)) return null
  if (
    target.shape !== undefined &&
    target.shape !== 'rectangle' &&
    isOutlinedShapeKind(target.shape)
  ) {
    return null
  }
  const length = Math.hypot(to.x - from.x, to.y - from.y)
  if (length === 0) return null
  const d = { x: (to.x - from.x) / length, y: (to.y - from.y) / length }
  const n = inwardNormal(target, to)
  const into = d.x * n.x + d.y * n.y
  const sin = Math.sin(ARROW_MIN_INCIDENCE)
  if (into <= 0 || into >= sin) return null

  // The shaft's component along the face, which the arrival keeps.
  const tx = d.x - into * n.x
  const ty = d.y - into * n.y
  const side = Math.hypot(tx, ty)
  const cos = Math.cos(ARROW_MIN_INCIDENCE)
  const arrive = {
    x: n.x * sin + (tx / side) * cos,
    y: n.y * sin + (ty / side) * cos,
  }

  // m: the unit perpendicular to the arrival on the source's side. +1 when it
  // is the arrival turned a quarter turn clockwise on screen, -1 otherwise.
  const toFrom = { x: from.x - to.x, y: from.y - to.y }
  const sigma = arrive.x * toFrom.y - arrive.y * toFrom.x > 0 ? 1 : -1
  const m = { x: -arrive.y * sigma, y: arrive.x * sigma }

  const arcLength = Math.min(TAIL_LENGTH, length * TAIL_MAX_SHARE)

  // The straight direction and the turn into the arrival for a radius, or
  // null when `from` is inside the circle or the turn is out of range.
  const fit = (radius: number): { u: Point; turn: number } | null => {
    const w = {
      x: to.x + m.x * radius - from.x,
      y: to.y + m.y * radius - from.y,
    }
    const distance = Math.hypot(w.x, w.y)
    if (distance <= radius * (1 + 1e-9)) return null
    const beta = Math.asin(radius / distance)
    const angle = Math.atan2(w.y, w.x) - sigma * beta
    const u = { x: Math.cos(angle), y: Math.sin(angle) }
    const turn =
      sigma *
      Math.atan2(
        u.x * arrive.y - u.y * arrive.x,
        u.x * arrive.x + u.y * arrive.y,
      )
    return turn > 0 && turn < TAIL_MAX_TURN ? { u, turn } : null
  }

  // The arc is radius * turn long and the turn depends on the radius, so
  // refine the radius from the turn the last guess gave.
  let radius =
    arcLength /
    Math.acos(Math.max(-1, Math.min(1, d.x * arrive.x + d.y * arrive.y)))
  let found: { u: Point; turn: number } | null = null
  for (let step = 0; step < TAIL_FIT_STEPS * 2 && !found; step += 1) {
    let candidate = fit(radius)
    for (let refine = 0; candidate && refine < TAIL_FIT_STEPS; refine += 1) {
      const next = arcLength / candidate.turn
      const refined = fit(next)
      if (!refined) break
      radius = next
      candidate = refined
    }
    if (candidate) found = candidate
    else radius /= 2
  }
  if (!found) return null

  const { u, turn } = found
  const centre = { x: to.x + m.x * radius, y: to.y + m.y * radius }
  // P is where the circle's radius is perpendicular to the straight part, on
  // the side opposite the centre's side of `u`.
  const join = {
    x: centre.x + sigma * u.y * radius,
    y: centre.y - sigma * u.x * radius,
  }
  const handle = (4 / 3) * Math.tan(turn / 4) * radius
  return {
    from,
    join,
    c0: { x: join.x + u.x * handle, y: join.y + u.y * handle },
    c1: { x: to.x - arrive.x * handle, y: to.y - arrive.y * handle },
    to,
  }
}

/** The polyline of a bent tail: the straight part, then a sample of the arc's cubic. */
function tailPolyline(tail: ConnectorTail): Array<Point> {
  const points: Array<Point> = [tail.from]
  for (let i = 0; i <= TAIL_SAMPLES; i += 1) {
    points.push(
      bezierAt(tail.join, tail.c0, tail.c1, tail.to, i / TAIL_SAMPLES),
    )
  }
  return points
}

/**
 * The bent tail a connector is STROKED along, or null when it has none:
 * anything but `straight` routing, or a straight line that arrives steeply
 * enough, leaves its face, ends free, or lands on a non-rect shape.
 */
export function connectorTail(
  source: EndpointGeometry | null | undefined,
  target: EndpointGeometry | null | undefined,
  routing: CanvasConnectorRouting,
): ConnectorTail | null {
  if (!source || !target || routing !== 'straight') return null
  const ends = endpoints(source, target)
  return ends ? tailOf(target, ends.from, ends.to) : null
}

/**
 * The polyline a connector is drawn and hit-tested along, or null when there
 * is nothing sensible to draw.
 *
 * A null END means an ATTACHED endpoint whose element is gone — the caller
 * could not resolve it. Callers MUST handle a null RESULT rather than treating
 * it as an error: a missing endpoint element, two ends on the same point and
 * two heavily overlapping elements are all ordinary board states, not faults.
 * The renderer skips, the hit-test misses, and the connector comes back on the
 * next move.
 *
 * `curvature` is accepted for EVERY routing and consumed by exactly one, and
 * that asymmetry is deliberate. `straight` and `elbow` have no bow to scale —
 * the bend a straight line takes into a grazing face is fixed, not a bow, and an elbow with one is
 * no longer orthogonal — so they IGNORE the value rather than reinterpreting
 * it, and a connector flipped to one of them and back keeps the bow it had.
 * Callers therefore pass a connector's stored curvature through
 * unconditionally instead of branching on routing at every call site, which is
 * one fewer place to forget.
 *
 * `obstacles` is read by `elbow` only: the world rects of the other elements
 * the route goes round (`planElbow`). `connectorPathOf` builds the list from
 * the scene. Without it the route still goes round its two end rects. An
 * elbow route may be shared with the route cache, so the result is read-only.
 */
export function connectorPath(
  source: EndpointGeometry | null | undefined,
  target: EndpointGeometry | null | undefined,
  routing: CanvasConnectorRouting,
  curvature?: number,
  obstacles: ReadonlyArray<WorldRect> = [],
): ReadonlyArray<Point> | null {
  if (!source || !target) return null
  switch (routing) {
    case 'straight': {
      const ends = endpoints(source, target)
      if (!ends) return null
      const tail = tailOf(target, ends.from, ends.to)
      return tail ? tailPolyline(tail) : [ends.from, ends.to]
    }
    case 'elbow':
      return planElbow(source, target, obstacles).path
    case 'curved':
      return curvedPath(source, target, curvature)
  }
}

/**
 * The three points of the open chevron at the TARGET end, oriented along the
 * path's final segment: `[tip, barbA, barbB]`, to be stroked barbA → tip →
 * barbB.
 *
 * `size` is the length of ONE BARB, not the head's reach back along the
 * shaft — the barbs sit at `ARROW_HALF_ANGLE` either side of it, so the head
 * only reaches `size * cos(ARROW_HALF_ANGLE)` backwards. Sizing by the barb
 * is what lets the angle be retuned without also resizing the head, since
 * the barb is the stroke a reader actually sees.
 *
 * Walks backwards from the tip for the first segment with a non-zero length
 * rather than blindly using the last pair of points: a sampled curve can end
 * with two coincident points at low tension, and normalising a zero-length
 * vector yields NaN — an arrowhead that silently vanishes and takes the whole
 * stroked path with it.
 *
 * `direction` overrides that walk with the EXACT arrival tangent, which a
 * `curved` connector or a bent `straight` tail has and a sampled polyline can only approach — see
 * `curveEndDirection`. It is what sits the head square to the face it points
 * at rather than square to the last 1/24th of the curve. Needs no
 * normalising, and a zero vector falls back to the walk rather than to NaN.
 */
export function arrowHead(
  points: ReadonlyArray<Point>,
  size: number,
  direction?: Point | null,
): Array<Point> | null {
  if (points.length < 2 || size <= 0) return null
  const tip = points[points.length - 1]
  let dx = direction?.x ?? 0
  let dy = direction?.y ?? 0
  if (dx === 0 && dy === 0) {
    for (let i = points.length - 2; i >= 0; i -= 1) {
      dx = tip.x - points[i].x
      dy = tip.y - points[i].y
      if (dx !== 0 || dy !== 0) break
    }
  }
  const length = Math.hypot(dx, dy)
  if (length === 0) return null

  const ux = dx / length
  const uy = dy / length
  // Perpendicular, for the two barb ends.
  const px = -uy
  const py = ux
  // Decomposing the rotation into "back along the shaft" + "out to the side"
  // rather than rotating (ux, uy) twice: both barbs share the back offset, so
  // this is the same two trig calls for the pair instead of four.
  const reach = size * Math.cos(ARROW_HALF_ANGLE)
  const spread = size * Math.sin(ARROW_HALF_ANGLE)
  const backX = tip.x - ux * reach
  const backY = tip.y - uy * reach
  return [
    tip,
    { x: backX + px * spread, y: backY + py * spread },
    { x: backX - px * spread, y: backY - py * spread },
  ]
}

/**
 * The axis-aligned box a path occupies.
 *
 * Used for hit-test culling and for anchoring the routing toolbar — never
 * persisted. A connector's stored width and height are a placeholder that
 * nothing reads (see `createCanvasElementSchema`), and writing this value
 * there would reintroduce exactly the staleness this module exists to avoid.
 */
export function connectorBounds(
  points: ReadonlyArray<Point>,
): WorldRect | null {
  if (points.length === 0) return null
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const point of points) {
    minX = Math.min(minX, point.x)
    minY = Math.min(minY, point.y)
    maxX = Math.max(maxX, point.x)
    maxY = Math.max(maxY, point.y)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

/**
 * The point at the middle of a path BY ARC LENGTH, which is where the routing
 * toolbar anchors and where a label would sit.
 *
 * Arc length, not the middle index: a sampled curve's points are not evenly
 * spaced, and an elbow's four points put index-2 at a corner rather than
 * anywhere a user would call the middle.
 */
export function pathMidpoint(points: ReadonlyArray<Point>): Point | null {
  if (points.length === 0) return null
  if (points.length === 1) return points[0]

  let total = 0
  for (let i = 1; i < points.length; i += 1) {
    total += Math.hypot(
      points[i].x - points[i - 1].x,
      points[i].y - points[i - 1].y,
    )
  }
  if (total === 0) return points[0]

  let travelled = 0
  const half = total / 2
  for (let i = 1; i < points.length; i += 1) {
    const segment = Math.hypot(
      points[i].x - points[i - 1].x,
      points[i].y - points[i - 1].y,
    )
    if (travelled + segment >= half) {
      const t = segment === 0 ? 0 : (half - travelled) / segment
      return {
        x: points[i - 1].x + (points[i].x - points[i - 1].x) * t,
        y: points[i - 1].y + (points[i].y - points[i - 1].y) * t,
      }
    }
    travelled += segment
  }
  return points[points.length - 1]
}
