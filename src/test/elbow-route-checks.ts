// src/test/elbow-route-checks.ts
// The elbow routing invariant, as a checker the unit tests share.
//
// An elbow route must:
//   - be made of axis-aligned segments with no zero-length segment;
//   - never turn straight back on itself;
//   - leave the source along its face normal and enter the target against the
//     target's face normal, at the port point on the drawn outline;
//   - cross no padded obstacle, and no padded end box except its own end's
//     box on the first or last segment;
//   - end with a segment at least as long as the arrowhead.
//
// `elbowShortJogs` checks one more rule separately, because some tight
// layouts have no route without it: no short S-step, that is, no interior
// segment shorter than the minimum whose two neighbours run the same way.
import type { EndpointGeometry } from '@/lib/canvas-engine/connector-geometry'
import type { RouteBox } from '@/lib/canvas-engine/elbow-router'
import type { WorldRect } from '@/lib/canvas-engine/hit-test'
import type { Point } from '@/lib/canvas-engine/camera'
import type { ConnectorAttach } from '@/lib/canvas-engine/scene'
import { CONNECTOR_ARROW_SIZE } from '@/lib/canvas-engine/render'
import { segmentEntersBox } from '@/lib/canvas-engine/elbow-router'
import {
  ANCHOR_ATTACH,
  ELBOW_CLEARANCE,
  anchorNormal,
  attachPoint,
  attachSide,
  clipToOutline,
  rectContainsRect,
} from '@/lib/canvas-engine/connector-geometry'

const CLOSE = 1e-6

function box(rect: WorldRect): RouteBox {
  return {
    x0: rect.x - ELBOW_CLEARANCE,
    y0: rect.y - ELBOW_CLEARANCE,
    x1: rect.x + rect.width + ELBOW_CLEARANCE,
    y1: rect.y + rect.height + ELBOW_CLEARANCE,
  }
}

function unit(a: Point, b: Point): Point {
  return { x: Math.sign(b.x - a.x), y: Math.sign(b.y - a.y) }
}

function near(a: Point, b: Point): boolean {
  return Math.abs(a.x - b.x) < CLOSE && Math.abs(a.y - b.y) < CLOSE
}

function area(end: EndpointGeometry): WorldRect {
  return 'point' in end
    ? { x: end.point.x, y: end.point.y, width: 0, height: 0 }
    : end.rect
}

/** The (point, normal) pairs a route may start or end at on `end`. */
function allowedPorts(
  end: EndpointGeometry,
): Array<{ point: Point; normal: Point }> | null {
  if ('point' in end) return null
  const attaches: Array<ConnectorAttach> = end.attach
    ? [end.attach]
    : Object.values(ANCHOR_ATTACH)
  return attaches.map((attach) => ({
    point: clipToOutline(
      end.rect,
      end.shape,
      attachPoint(end.rect, attach),
      end.cornerRadius,
    ),
    normal: anchorNormal(attachSide(attach)),
  }))
}

/**
 * Every rule `path` breaks, as readable strings; empty when it keeps them all.
 * `obstacles` are the unpadded rects of every element the line must avoid:
 * not the ends and not a container of either end.
 */
export function elbowViolations(
  path: Array<Point> | null,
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
    'point' in source || rectContainsRect(source.rect, area(target))
      ? null
      : box(source.rect)
  const targetBox =
    'point' in target || rectContainsRect(target.rect, area(source))
      ? null
      : box(target.rect)
  const boxes: Array<{
    name: string
    box: RouteBox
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
      if (!segmentEntersBox(path[k], path[k + 1], entry.box)) continue
      if (entry.own === 'source' && k === 0) continue
      if (entry.own === 'target' && k === last) continue
      problems.push(`segment ${k} enters ${entry.name}`)
    }
  }

  const sourcePorts = allowedPorts(source)
  if (sourcePorts) {
    const leave = unit(path[0], path[1])
    const ok = sourcePorts.some(
      (port) =>
        near(port.point, path[0]) &&
        port.normal.x === leave.x &&
        port.normal.y === leave.y,
    )
    if (!ok) problems.push('does not leave the source square to a face')
  }
  const targetPorts = allowedPorts(target)
  if (targetPorts) {
    const end = path[path.length - 1]
    const arrive = unit(path[path.length - 2], end)
    const ok = targetPorts.some(
      (port) =>
        near(port.point, end) &&
        port.normal.x === -arrive.x &&
        port.normal.y === -arrive.y,
    )
    if (!ok) problems.push('does not enter the target square to a face')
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
  path: Array<Point> | null,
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
