// src/lib/canvas-engine/elbow-router.ts
// Orthogonal routing for `elbow` connectors around padded obstacle boxes.
//
// The router builds a sparse orthogonal grid from the obstacle edges, the
// port and stub lines, the midpoints between neighbouring lines and the search
// region's bounds. It runs A* over (grid node, travel direction) states. The
// cost of a route is its length plus `bendCost` for every 90-degree turn, so
// among routes of equal length the one with fewer bends wins. Each interior
// segment (one that starts and ends at a turn) shorter than `minSegment` adds
// `shortSegmentCost`, so a route with a small sideways step loses to every
// route without one that costs less than `shortSegmentCost` more. Ties are
// broken by insertion order, so the same input always gives the same route.
//
// To know the length of each interior segment, a turn is one move that runs
// the whole new segment: from the turn node to every grid node along the new
// direction, up to and including the first node at least `minSegment` away.
// Going straight on from there is a one-node move with no extra cost.
//
// Every route starts at a source port, runs its stub straight out of the face,
// travels on the grid, and ends with the target port's stub straight into the
// face. Grid nodes and grid edges that lie in the open interior of any box are
// blocked, so the part of the route between the two stub tips never enters a
// box. Touching a box edge is allowed.
//
// Pure module: no React, no DOM, no scene. World coordinates throughout.

import type { Point } from './camera'

/** An axis-aligned box as its two corners. */
export interface RouteBox {
  x0: number
  y0: number
  x1: number
  y1: number
}

/**
 * One place a route may start or end.
 *
 * `point` lies on the end's outline. `stub` is where the route may first turn:
 * straight out of the face, clear of the end's own padded box. A port with a
 * null `normal` has no stub: its `stub` equals its `point`, and the route may
 * leave or arrive in any direction.
 */
export interface RoutePort {
  point: Point
  stub: Point
  normal: Point | null
  /** Index in `boxes` of this port's own end box, which its stub may cross; -1 for none. */
  ownBox: number
}

export interface RouteRequest {
  sources: ReadonlyArray<RoutePort>
  targets: ReadonlyArray<RoutePort>
  /** Padded obstacle boxes, the end boxes included. */
  boxes: ReadonlyArray<RouteBox>
  /** The route stays inside this box. */
  region: RouteBox
  /** Cost of one 90-degree turn, in world units of length. */
  bendCost: number
  /** Interior segments shorter than this pay `shortSegmentCost`. */
  minSegment: number
  /**
   * Extra cost of one interior segment shorter than `minSegment`, in world
   * units of length. Infinity forbids such segments.
   */
  shortSegmentCost: number
}

/**
 * The largest grid the router searches. A grid above it is rebuilt without
 * the midpoint lines. When it is still above it, the router returns null.
 */
const MAX_GRID_NODES = 160_000

const DX = [1, 0, -1, 0]
const DY = [0, 1, 0, -1]

/** The direction index of an axis unit vector: 0 = +x, 1 = +y, 2 = -x, 3 = -y. */
function directionOf(normal: Point): number {
  if (normal.x > 0) return 0
  if (normal.y > 0) return 1
  if (normal.x < 0) return 2
  return 3
}

function strictlyInside(box: RouteBox, x: number, y: number): boolean {
  return x > box.x0 && x < box.x1 && y > box.y0 && y < box.y1
}

/** Does the orthogonal segment a-b pass through the open interior of `box`? */
export function segmentEntersBox(a: Point, b: Point, box: RouteBox): boolean {
  const x0 = Math.min(a.x, b.x)
  const x1 = Math.max(a.x, b.x)
  const y0 = Math.min(a.y, b.y)
  const y1 = Math.max(a.y, b.y)
  if (x0 === x1) return x0 > box.x0 && x0 < box.x1 && y0 < box.y1 && y1 > box.y0
  if (y0 === y1) return y0 > box.y0 && y0 < box.y1 && x0 < box.x1 && x1 > box.x0
  return x0 < box.x1 && x1 > box.x0 && y0 < box.y1 && y1 > box.y0
}

/**
 * Sorted unique values of `raw` inside `[lo, hi]`. With `midpoints`, the
 * midpoint of each neighbouring pair is added too.
 */
function gridLines(
  raw: Array<number>,
  lo: number,
  hi: number,
  midpoints: boolean,
): Array<number> {
  const base = raw
    .filter((value) => value >= lo && value <= hi)
    .sort((a, b) => a - b)
  const unique: Array<number> = []
  for (const value of base) {
    if (unique.length === 0 || value !== unique[unique.length - 1]) {
      unique.push(value)
    }
  }
  const lines: Array<number> = []
  for (let i = 0; i < unique.length; i += 1) {
    if (midpoints && i > 0) lines.push((unique[i - 1] + unique[i]) / 2)
    lines.push(unique[i])
  }
  return lines
}

/** Index of `value` in the sorted `lines`, or -1. */
function indexOf(lines: Array<number>, value: number): number {
  let lo = 0
  let hi = lines.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid] === value) return mid
    if (lines[mid] < value) lo = mid + 1
    else hi = mid - 1
  }
  return -1
}

/** First index whose line is greater than `value`. */
function firstAbove(lines: Array<number>, value: number): number {
  let lo = 0
  let hi = lines.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid] > value) hi = mid
    else lo = mid + 1
  }
  return lo
}

/** First index whose line is greater than or equal to `value`. */
function firstAtLeast(lines: Array<number>, value: number): number {
  let lo = 0
  let hi = lines.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid] >= value) hi = mid
    else lo = mid + 1
  }
  return lo
}

/** A binary min-heap of states keyed by (cost, insertion order). */
class StateHeap {
  private cost: Array<number> = []
  private order: Array<number> = []
  private state: Array<number> = []
  private next = 0

  get size(): number {
    return this.state.length
  }

  peekCost(): number {
    return this.cost[0]
  }

  push(cost: number, state: number): void {
    this.cost.push(cost)
    this.order.push(this.next++)
    this.state.push(state)
    let i = this.state.length - 1
    while (i > 0) {
      const parent = (i - 1) >> 1
      if (!this.less(i, parent)) break
      this.swap(i, parent)
      i = parent
    }
  }

  pop(): number {
    const top = this.state[0]
    const last = this.state.length - 1
    this.swap(0, last)
    this.cost.pop()
    this.order.pop()
    this.state.pop()
    let i = 0
    for (;;) {
      const left = 2 * i + 1
      const right = left + 1
      let smallest = i
      if (left < this.state.length && this.less(left, smallest)) smallest = left
      if (right < this.state.length && this.less(right, smallest)) {
        smallest = right
      }
      if (smallest === i) break
      this.swap(i, smallest)
      i = smallest
    }
    return top
  }

  private less(a: number, b: number): boolean {
    return (
      this.cost[a] < this.cost[b] ||
      (this.cost[a] === this.cost[b] && this.order[a] < this.order[b])
    )
  }

  private swap(a: number, b: number): void {
    const cost = this.cost[a]
    this.cost[a] = this.cost[b]
    this.cost[b] = cost
    const order = this.order[a]
    this.order[a] = this.order[b]
    this.order[b] = order
    const state = this.state[a]
    this.state[a] = this.state[b]
    this.state[b] = state
  }
}

/** Drop repeated points and the middle point of every three collinear points. */
export function simplifyOrthogonal(points: Array<Point>): Array<Point> {
  const unique: Array<Point> = []
  for (const point of points) {
    const last = unique.at(-1)
    if (!last || last.x !== point.x || last.y !== point.y) unique.push(point)
  }
  const out: Array<Point> = []
  for (const point of unique) {
    while (out.length >= 2) {
      const a = out[out.length - 2]
      const b = out[out.length - 1]
      const collinear =
        (a.x === b.x && b.x === point.x) || (a.y === b.y && b.y === point.y)
      if (!collinear) break
      out.pop()
    }
    out.push(point)
  }
  return out
}

/** A stub is usable when it crosses no box except its own end's. */
function stubClear(port: RoutePort, boxes: ReadonlyArray<RouteBox>): boolean {
  for (let k = 0; k < boxes.length; k += 1) {
    if (k === port.ownBox) continue
    if (segmentEntersBox(port.point, port.stub, boxes[k])) return false
    if (strictlyInside(boxes[k], port.stub.x, port.stub.y)) return false
  }
  return true
}

/**
 * The cheapest orthogonal route from one of `sources` to one of `targets`, or
 * null when every route would enter a box or leave the region, or when the
 * grid stays above `MAX_GRID_NODES` without its midpoint lines.
 */
export function routeOrthogonal(request: RouteRequest): Array<Point> | null {
  const { region, bendCost, minSegment, shortSegmentCost } = request
  const boxes = request.boxes.filter(
    (box) =>
      box.x0 < region.x1 &&
      box.x1 > region.x0 &&
      box.y0 < region.y1 &&
      box.y1 > region.y0,
  )
  const ownIndex = (port: RoutePort) =>
    port.ownBox < 0 ? -1 : boxes.indexOf(request.boxes[port.ownBox])
  const sources = request.sources
    .map((port) => ({ ...port, ownBox: ownIndex(port) }))
    .filter((port) => stubClear(port, boxes))
  const targets = request.targets
    .map((port) => ({ ...port, ownBox: ownIndex(port) }))
    .filter((port) => stubClear(port, boxes))
  if (sources.length === 0 || targets.length === 0) return null

  const rawX = [region.x0, region.x1]
  const rawY = [region.y0, region.y1]
  for (const box of boxes) rawX.push(box.x0, box.x1)
  for (const box of boxes) rawY.push(box.y0, box.y1)
  for (const port of [...sources, ...targets]) {
    rawX.push(port.stub.x)
    rawY.push(port.stub.y)
  }
  let xs = gridLines(rawX, region.x0, region.x1, true)
  let ys = gridLines(rawY, region.y0, region.y1, true)
  if (xs.length * ys.length > MAX_GRID_NODES) {
    // A dense region: keep only the edge, stub and region lines.
    xs = gridLines(rawX, region.x0, region.x1, false)
    ys = gridLines(rawY, region.y0, region.y1, false)
  }
  const nx = xs.length
  const ny = ys.length
  const nodes = nx * ny
  if (nodes > MAX_GRID_NODES) return null

  // Node (i, j) is index j * nx + i. hBlocked marks the edge to (i + 1, j),
  // vBlocked the edge to (i, j + 1).
  const nodeBlocked = new Uint8Array(nodes)
  const hBlocked = new Uint8Array(nodes)
  const vBlocked = new Uint8Array(nodes)
  for (const box of boxes) {
    const iIn0 = firstAbove(xs, box.x0)
    const iIn1 = firstAtLeast(xs, box.x1)
    const jIn0 = firstAbove(ys, box.y0)
    const jIn1 = firstAtLeast(ys, box.y1)
    // Rows strictly inside the box: nodes inside it and horizontal edges
    // that overlap its x range.
    for (let j = jIn0; j < jIn1; j += 1) {
      for (let i = iIn0; i < iIn1; i += 1) nodeBlocked[j * nx + i] = 1
      const iEdge0 = Math.max(0, firstAbove(xs, box.x0) - 1)
      for (let i = iEdge0; i < nx - 1 && xs[i] < box.x1; i += 1) {
        if (xs[i + 1] > box.x0) hBlocked[j * nx + i] = 1
      }
    }
    // Columns strictly inside the box: vertical edges that overlap its y range.
    for (let i = iIn0; i < iIn1; i += 1) {
      const jEdge0 = Math.max(0, firstAbove(ys, box.y0) - 1)
      for (let j = jEdge0; j < ny - 1 && ys[j] < box.y1; j += 1) {
        if (ys[j + 1] > box.y0) vBlocked[j * nx + i] = 1
      }
    }
  }

  const nodeOf = (point: Point): number => {
    const i = indexOf(xs, point.x)
    const j = indexOf(ys, point.y)
    return i < 0 || j < 0 ? -1 : j * nx + i
  }

  // Target nodes: arrival direction (-1 for a free end) and the stub length.
  const goals = new Map<
    number,
    Array<{ arrive: number; extra: number; port: RoutePort }>
  >()
  for (const port of targets) {
    const node = nodeOf(port.stub)
    if (node < 0 || nodeBlocked[node]) continue
    const arrive = port.normal ? (directionOf(port.normal) + 2) % 4 : -1
    const extra =
      Math.abs(port.point.x - port.stub.x) +
      Math.abs(port.point.y - port.stub.y)
    const list = goals.get(node) ?? []
    list.push({ arrive, extra, port })
    goals.set(node, list)
  }
  if (goals.size === 0) return null
  // A lower bound on the cost left from a node: the grid distance to the
  // nearest target stub, plus one bend when the stub differs on both axes.
  const goalStubs = targets.map((port) => port.stub)
  const estimate = new Float64Array(nodes).fill(-1)
  const heuristic = (node: number): number => {
    if (estimate[node] >= 0) return estimate[node]
    const x = xs[node % nx]
    const y = ys[Math.floor(node / nx)]
    let best = Infinity
    for (const stub of goalStubs) {
      const dx = Math.abs(x - stub.x)
      const dy = Math.abs(y - stub.y)
      best = Math.min(best, dx + dy + (dx > 0 && dy > 0 ? bendCost : 0))
    }
    estimate[node] = best
    return best
  }

  const states = nodes * 4
  const cost = new Float64Array(states).fill(Infinity)
  const parent = new Int32Array(states).fill(-1)
  const startPort = new Map<number, RoutePort>()
  const heap = new StateHeap()
  /** Record a cheaper way to reach `to` from `from`, and queue it. */
  const relax = (from: number, to: number, toCost: number): void => {
    if (toCost >= cost[to]) return
    cost[to] = toCost
    parent[to] = from
    heap.push(toCost + heuristic(to >> 2), to)
  }
  for (const port of sources) {
    const node = nodeOf(port.stub)
    if (node < 0 || nodeBlocked[node]) continue
    const stubLength =
      Math.abs(port.point.x - port.stub.x) +
      Math.abs(port.point.y - port.stub.y)
    const directions = port.normal ? [directionOf(port.normal)] : [0, 1, 2, 3]
    for (const direction of directions) {
      const state = node * 4 + direction
      if (stubLength >= cost[state]) continue
      cost[state] = stubLength
      startPort.set(state, port)
      heap.push(stubLength + heuristic(node), state)
    }
  }

  let bestCost = Infinity
  let bestState = -1
  // The node a turn move landed on when that move itself reached the target,
  // or -1 when the route ends at `bestState`'s own node.
  let bestLanding = -1
  let bestTarget: RoutePort | null = null
  while (heap.size > 0) {
    if (heap.peekCost() >= bestCost) break
    const state = heap.pop()
    const node = state >> 2
    const direction = state & 3
    const g = cost[state]
    const here = goals.get(node)
    if (here) {
      for (const goal of here) {
        if (goal.arrive >= 0 && direction === (goal.arrive + 2) % 4) continue
        const total =
          g +
          goal.extra +
          (goal.arrive < 0 || goal.arrive === direction ? 0 : bendCost)
        if (total < bestCost) {
          bestCost = total
          bestState = state
          bestLanding = -1
          bestTarget = goal.port
        }
      }
    }
    const i = node % nx
    const j = (node - i) / nx
    for (let turn = 0; turn < 4; turn += 1) {
      if (turn === (direction + 2) % 4) continue
      const horizontal = turn === 0 || turn === 2
      let ci = i
      let cj = j
      let length = 0
      for (;;) {
        const ni = ci + DX[turn]
        const nj = cj + DY[turn]
        if (ni < 0 || nj < 0 || ni >= nx || nj >= ny) break
        const from = cj * nx + ci
        const next = nj * nx + ni
        if (nodeBlocked[next]) break
        if (turn === 0 && hBlocked[from]) break
        if (turn === 2 && hBlocked[next]) break
        if (turn === 1 && vBlocked[from]) break
        if (turn === 3 && vBlocked[next]) break
        length += horizontal
          ? Math.abs(xs[ni] - xs[ci])
          : Math.abs(ys[nj] - ys[cj])
        ci = ni
        cj = nj
        if (turn === direction) {
          // Straight on: one node, no turn, no segment ends here.
          relax(state, next * 4 + turn, g + length)
          break
        }
        const short = length < minSegment
        if (short) {
          // A target reached straight along this new segment makes it the
          // last segment, which no turn ends: no short-segment cost.
          const landed = goals.get(next)
          if (landed) {
            for (const goal of landed) {
              if (goal.arrive >= 0 && goal.arrive !== turn) continue
              const total = g + bendCost + length + goal.extra
              if (total < bestCost) {
                bestCost = total
                bestState = state
                bestLanding = next
                bestTarget = goal.port
              }
            }
          }
        }
        if (!short || shortSegmentCost < Infinity) {
          relax(
            state,
            next * 4 + turn,
            g + bendCost + length + (short ? shortSegmentCost : 0),
          )
        }
        if (!short) break
      }
    }
  }
  if (bestState < 0 || !bestTarget) return null

  const trail: Array<Point> = []
  if (bestLanding >= 0) {
    trail.push({ x: xs[bestLanding % nx], y: ys[Math.floor(bestLanding / nx)] })
  }
  let state = bestState
  while (state >= 0) {
    const node = state >> 2
    trail.push({ x: xs[node % nx], y: ys[Math.floor(node / nx)] })
    if (parent[state] < 0) break
    state = parent[state]
  }
  const first = startPort.get(state)
  if (!first) return null
  trail.reverse()
  return simplifyOrthogonal([
    { ...first.point },
    ...trail,
    { ...bestTarget.point },
  ])
}
