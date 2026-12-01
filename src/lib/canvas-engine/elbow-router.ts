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
// face. With no `softCost`, grid nodes and grid edges that lie in the open
// interior of any box are blocked, so the part of the route between the two
// stub tips never enters a box. Touching a box edge is allowed. With a
// `softCost`, only the ports' own end boxes block; entering any other box
// costs `softCost` once per box entered, so the route crosses the fewest boxes
// it can and keeps clear of the rest.
//
// Before A*, one pass over the grid works out, for every node, the fewest
// boxes a route from that node to a target stub must enter. In blocking mode
// that is reachability: when no source stub can reach a target stub, the
// router stops at once. In soft mode the count times `softCost` joins the
// A* estimate, so the search heads for the cheapest crossing instead of
// first exploring every node it can reach for free.
//
// The search takes at most `budget` states off its queue. The grid arrays are
// kept between calls and grown when a larger grid needs them.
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
 * straight out of the face along `normal`, clear of the end's own padded box.
 */
export interface RoutePort {
  point: Point
  stub: Point
  /** The unit vector straight out of the face. */
  normal: Point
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
  /**
   * Cost of entering one box that is not a port's own end box. Absent: every
   * box blocks.
   */
  softCost?: number
  /** The most states the search takes off its queue. Default `ROUTE_EXPANSION_BUDGET`. */
  budget?: number
}

/**
 * Why a search ended:
 *   - found: `path` holds the route;
 *   - no-port: every stub of the sources or of the targets crosses a box;
 *   - grid-cap: the grid stays above `MAX_GRID_NODES` without its midpoint lines;
 *   - unreachable: no grid path joins a source stub to a target stub;
 *   - budget: the search took `budget` states off its queue without finishing;
 *   - no-route: the search ran out of states.
 */
export type RouteCause =
  'found' | 'no-port' | 'grid-cap' | 'unreachable' | 'budget' | 'no-route'

export interface RouteOutcome {
  path: Array<Point> | null
  cause: RouteCause
}

/**
 * The largest grid the router searches. A grid above it is rebuilt without
 * the midpoint lines. When it is still above it, the search ends 'grid-cap'.
 */
export const MAX_GRID_NODES = 160_000

/**
 * The most states one search takes off its queue: a quarter of the states of
 * the largest grid. Ordinary routes take far fewer (see the perf test).
 */
export const ROUTE_EXPANSION_BUDGET = MAX_GRID_NODES

/** Counters of router work since the last `resetRouteWork`. */
export interface RouteWork {
  /** Calls of `routeOrthogonal`. */
  searches: number
  /** States taken off the A* queue, summed over every search. */
  expansions: number
}

const work: RouteWork = { searches: 0, expansions: 0 }

/** A copy of the work counters. */
export function routeWork(): RouteWork {
  return { ...work }
}

export function resetRouteWork(): void {
  work.searches = 0
  work.expansions = 0
}

const DX = [1, 0, -1, 0]
const DY = [0, 1, 0, -1]

/** A distance larger than any count of boxes: the node cannot reach a target. */
const FAR = 0x3fffffff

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
function segmentEntersBox(a: Point, b: Point, box: RouteBox): boolean {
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

/**
 * A binary min-heap of states keyed by (cost, insertion order), on typed
 * arrays that grow by doubling and are kept between searches.
 */
class StateHeap {
  private cost = new Float64Array(1024)
  private order = new Float64Array(1024)
  private state = new Int32Array(1024)
  private next = 0
  size = 0

  clear(): void {
    this.size = 0
    this.next = 0
  }

  peekCost(): number {
    return this.cost[0]
  }

  push(cost: number, state: number): void {
    if (this.size === this.state.length) this.grow()
    let i = this.size
    this.size += 1
    const order = this.next
    this.next += 1
    while (i > 0) {
      const parent = (i - 1) >> 1
      const pc = this.cost[parent]
      if (pc < cost || (pc === cost && this.order[parent] < order)) break
      this.cost[i] = pc
      this.order[i] = this.order[parent]
      this.state[i] = this.state[parent]
      i = parent
    }
    this.cost[i] = cost
    this.order[i] = order
    this.state[i] = state
  }

  pop(): number {
    const top = this.state[0]
    this.size -= 1
    const n = this.size
    if (n === 0) return top
    const cost = this.cost[n]
    const order = this.order[n]
    const state = this.state[n]
    let i = 0
    for (;;) {
      const left = 2 * i + 1
      if (left >= n) break
      const right = left + 1
      let child = left
      if (
        right < n &&
        (this.cost[right] < this.cost[left] ||
          (this.cost[right] === this.cost[left] &&
            this.order[right] < this.order[left]))
      ) {
        child = right
      }
      const cc = this.cost[child]
      if (cost < cc || (cost === cc && order < this.order[child])) break
      this.cost[i] = cc
      this.order[i] = this.order[child]
      this.state[i] = this.state[child]
      i = child
    }
    this.cost[i] = cost
    this.order[i] = order
    this.state[i] = state
    return top
  }

  private grow(): void {
    const length = this.state.length * 2
    const cost = new Float64Array(length)
    cost.set(this.cost)
    this.cost = cost
    const order = new Float64Array(length)
    order.set(this.order)
    this.order = order
    const state = new Int32Array(length)
    state.set(this.state)
    this.state = state
  }
}

/**
 * The arrays one search works in, kept between searches. Each is grown to
 * the size the grid needs and cleared over that length only.
 */
const scratch = {
  nodeBlocked: new Uint8Array(0),
  hBlocked: new Uint8Array(0),
  vBlocked: new Uint8Array(0),
  /** Soft mode: boxes entered by the move along edge `e` in direction `d`, at `e * 4 + d`. */
  enter: new Uint16Array(0),
  /** Fewest boxes entered from each node to a target stub; FAR when none is reachable. */
  floor: new Int32Array(0),
  queue: new Int32Array(0),
  estimate: new Float64Array(0),
  cost: new Float64Array(0),
  parent: new Int32Array(0),
  heap: new StateHeap(),
}

/**
 * `array` when it holds `length` items, else a new one. A new array doubles
 * the old size to save later growth, but never past the size the largest
 * grid needs: `MAX_GRID_NODES` per node, four per node for states.
 */
function ensure<T extends { length: number }>(
  array: T,
  length: number,
  make: (length: number) => T,
): T {
  if (array.length >= length) return array
  const limit = length > MAX_GRID_NODES ? 4 * MAX_GRID_NODES : MAX_GRID_NODES
  return make(Math.max(length, Math.min(array.length * 2, limit)))
}

/** A sparse grid: node (i, j) is index j * nx + i, at (xs[i], ys[j]). */
interface Grid {
  xs: Array<number>
  ys: Array<number>
  nx: number
  ny: number
  nodes: number
}

/** The grid for `boxes` and the port stubs in `region`, or null over the size cap. */
function buildGrid(
  region: RouteBox,
  boxes: ReadonlyArray<RouteBox>,
  ports: ReadonlyArray<RoutePort>,
): Grid | null {
  const rawX = [region.x0, region.x1]
  const rawY = [region.y0, region.y1]
  for (const box of boxes) rawX.push(box.x0, box.x1)
  for (const box of boxes) rawY.push(box.y0, box.y1)
  for (const port of ports) {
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
  return nodes > MAX_GRID_NODES ? null : { xs, ys, nx, ny, nodes }
}

/**
 * Mark the grid against `boxes`. A box with `hard[k]` set blocks the nodes
 * strictly inside it and the edges through its interior (`hBlocked` marks
 * the edge from (i, j) to (i + 1, j), `vBlocked` the edge to (i, j + 1)).
 * Any other box adds 1 to `enter` for each move that goes from a node not
 * strictly inside it into its interior.
 */
function markBlocked(
  grid: Grid,
  boxes: ReadonlyArray<RouteBox>,
  hard: Uint8Array,
  soft: boolean,
): void {
  const { xs, ys, nx, ny, nodes } = grid
  scratch.nodeBlocked = ensure(
    scratch.nodeBlocked,
    nodes,
    (n) => new Uint8Array(n),
  )
  scratch.hBlocked = ensure(scratch.hBlocked, nodes, (n) => new Uint8Array(n))
  scratch.vBlocked = ensure(scratch.vBlocked, nodes, (n) => new Uint8Array(n))
  const { nodeBlocked, hBlocked, vBlocked } = scratch
  nodeBlocked.fill(0, 0, nodes)
  hBlocked.fill(0, 0, nodes)
  vBlocked.fill(0, 0, nodes)
  if (soft) {
    scratch.enter = ensure(scratch.enter, nodes * 4, (n) => new Uint16Array(n))
    scratch.enter.fill(0, 0, nodes * 4)
  }
  const { enter } = scratch
  boxes.forEach((box, k) => {
    const blocks = hard[k] === 1
    const iIn0 = firstAbove(xs, box.x0)
    const iIn1 = firstAtLeast(xs, box.x1)
    const jIn0 = firstAbove(ys, box.y0)
    const jIn1 = firstAtLeast(ys, box.y1)
    // Rows strictly inside the box: nodes inside it and horizontal edges
    // that overlap its x range.
    for (let j = jIn0; j < jIn1; j += 1) {
      if (blocks) {
        for (let i = iIn0; i < iIn1; i += 1) nodeBlocked[j * nx + i] = 1
      }
      for (
        let i = Math.max(0, iIn0 - 1);
        i < nx - 1 && xs[i] < box.x1;
        i += 1
      ) {
        if (xs[i + 1] <= box.x0) continue
        const edge = j * nx + i
        if (blocks) {
          hBlocked[edge] = 1
        } else {
          if (xs[i] <= box.x0) enter[edge * 4] += 1
          if (xs[i + 1] >= box.x1) enter[edge * 4 + 2] += 1
        }
      }
    }
    // Columns strictly inside the box: vertical edges that overlap its y range.
    for (let i = iIn0; i < iIn1; i += 1) {
      for (
        let j = Math.max(0, jIn0 - 1);
        j < ny - 1 && ys[j] < box.y1;
        j += 1
      ) {
        if (ys[j + 1] <= box.y0) continue
        const edge = j * nx + i
        if (blocks) {
          vBlocked[edge] = 1
        } else {
          if (ys[j] <= box.y0) enter[edge * 4 + 1] += 1
          if (ys[j + 1] >= box.y1) enter[edge * 4 + 3] += 1
        }
      }
    }
  })
}

/**
 * Fill `scratch.floor` with the fewest boxes a route from each node must
 * enter to reach a goal node, seeded with each goal's own count. A node that
 * reaches no goal keeps FAR. Levels are visited in order of the count; within
 * a level a typed queue holds the nodes, and nodes for a later level wait in
 * `later`.
 */
function crossingFloor(
  grid: Grid,
  seeds: ReadonlyArray<{ node: number; count: number }>,
  soft: boolean,
): Int32Array {
  const { nx, ny, nodes } = grid
  scratch.floor = ensure(scratch.floor, nodes, (n) => new Int32Array(n))
  scratch.queue = ensure(scratch.queue, nodes, (n) => new Int32Array(n))
  const { floor, queue, nodeBlocked, hBlocked, vBlocked, enter } = scratch
  floor.fill(FAR, 0, nodes)
  const later: Array<Array<number> | undefined> = []
  for (const { node, count } of seeds) {
    if (count >= floor[node]) continue
    floor[node] = count
    ;(later[count] ??= []).push(node)
  }
  for (let level = 0; level < later.length; level += 1) {
    let head = 0
    let tail = 0
    for (const node of later[level] ?? []) {
      if (floor[node] === level) queue[tail++] = node
    }
    while (head < tail) {
      const b = queue[head++]
      const i = b % nx
      const j = (b - i) / nx
      // Each neighbour `a` and the move a -> b: its edge index and direction.
      for (let side = 0; side < 4; side += 1) {
        let a: number
        let edge: number
        let direction: number
        if (side === 0) {
          if (i === 0) continue
          a = b - 1
          edge = a
          direction = 0
          if (hBlocked[edge]) continue
        } else if (side === 1) {
          if (i === nx - 1) continue
          a = b + 1
          edge = b
          direction = 2
          if (hBlocked[edge]) continue
        } else if (side === 2) {
          if (j === 0) continue
          a = b - nx
          edge = a
          direction = 1
          if (vBlocked[edge]) continue
        } else {
          if (j === ny - 1) continue
          a = b + nx
          edge = b
          direction = 3
          if (vBlocked[edge]) continue
        }
        if (nodeBlocked[a]) continue
        const step = soft ? enter[edge * 4 + direction] : 0
        const reach = level + step
        if (reach >= floor[a]) continue
        floor[a] = reach
        if (step === 0) queue[tail++] = a
        else (later[reach] ??= []).push(a)
      }
    }
  }
  return floor
}

/** A port whose stub is usable, with the boxes its stub enters. */
interface UsablePort {
  port: RoutePort
  node: number
  /** Boxes, other than its own, that the stub enters on its way. */
  entered: number
}

/**
 * The ports whose stub crosses no blocking box, each with the soft boxes it
 * enters. A source stub runs from the point out to the tip and enters every
 * box it meets. A target stub runs from the tip in to the point and enters
 * the boxes that do not already hold the tip.
 */
function usablePorts(
  ports: ReadonlyArray<RoutePort>,
  boxes: ReadonlyArray<RouteBox>,
  hard: Uint8Array,
  grid: Grid,
  isTarget: boolean,
): Array<UsablePort> {
  const out: Array<UsablePort> = []
  for (const port of ports) {
    let blocked = false
    let entered = 0
    for (let k = 0; k < boxes.length && !blocked; k += 1) {
      if (k === port.ownBox) continue
      const meets = segmentEntersBox(port.point, port.stub, boxes[k])
      if (!meets) continue
      if (hard[k]) blocked = true
      else if (
        !isTarget ||
        !strictlyInside(boxes[k], port.stub.x, port.stub.y)
      ) {
        entered += 1
      }
    }
    if (blocked) continue
    const i = indexOf(grid.xs, port.stub.x)
    const j = indexOf(grid.ys, port.stub.y)
    if (i < 0 || j < 0) continue
    const node = j * grid.nx + i
    if (scratch.nodeBlocked[node]) continue
    out.push({ port, node, entered })
  }
  return out
}

/** Where the cheapest route ended, for `reconstruct`. */
interface SearchEnd {
  state: number
  /** The node a turn move landed on when that move reached the target, or -1. */
  landing: number
  target: RoutePort
  start: RoutePort
}

/**
 * A* over (node, direction) states from the source stubs to the target stubs.
 * Returns where the cheapest route ended, or the cause when there is none.
 */
function search(
  grid: Grid,
  sources: ReadonlyArray<UsablePort>,
  targets: ReadonlyArray<UsablePort>,
  floor: Int32Array,
  request: RouteRequest,
): SearchEnd | 'budget' | 'no-route' {
  const { xs, ys, nx, ny, nodes } = grid
  const { bendCost, minSegment, shortSegmentCost } = request
  const softCost = request.softCost ?? 0
  const soft = request.softCost !== undefined
  const budget = request.budget ?? ROUTE_EXPANSION_BUDGET
  const { nodeBlocked, hBlocked, vBlocked, enter } = scratch

  // Target nodes: arrival direction and the cost from the stub tip to the face.
  const goals = new Map<
    number,
    Array<{ arrive: number; extra: number; port: RoutePort }>
  >()
  for (const { port, node, entered } of targets) {
    const extra =
      Math.abs(port.point.x - port.stub.x) +
      Math.abs(port.point.y - port.stub.y) +
      entered * softCost
    const list = goals.get(node) ?? []
    list.push({ arrive: (directionOf(port.normal) + 2) % 4, extra, port })
    goals.set(node, list)
  }
  // A lower bound on the cost left from a node: the boxes it must still enter
  // times `softCost`, plus the grid distance to the nearest target stub, plus
  // one bend when that stub differs on both axes.
  const goalStubs = targets.map(({ port }) => port.stub)
  scratch.estimate = ensure(scratch.estimate, nodes, (n) => new Float64Array(n))
  const { estimate } = scratch
  estimate.fill(-1, 0, nodes)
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
    estimate[node] = best + floor[node] * softCost
    return estimate[node]
  }

  const states = nodes * 4
  scratch.cost = ensure(scratch.cost, states, (n) => new Float64Array(n))
  scratch.parent = ensure(scratch.parent, states, (n) => new Int32Array(n))
  const { cost, parent, heap } = scratch
  cost.fill(Infinity, 0, states)
  parent.fill(-1, 0, states)
  heap.clear()
  const startPort = new Map<number, RoutePort>()
  /** Record a cheaper way to reach `to` from `from`, and queue it. */
  const relax = (from: number, to: number, toCost: number): void => {
    if (toCost >= cost[to]) return
    if (floor[to >> 2] >= FAR) return
    cost[to] = toCost
    parent[to] = from
    heap.push(toCost + heuristic(to >> 2), to)
  }
  for (const { port, node, entered } of sources) {
    if (floor[node] >= FAR) continue
    const stubCost =
      Math.abs(port.point.x - port.stub.x) +
      Math.abs(port.point.y - port.stub.y) +
      entered * softCost
    const state = node * 4 + directionOf(port.normal)
    if (stubCost >= cost[state]) continue
    cost[state] = stubCost
    startPort.set(state, port)
    heap.push(stubCost + heuristic(node), state)
  }

  let bestCost = Infinity
  let bestState = -1
  let bestLanding = -1
  let bestTarget: RoutePort | null = null
  let taken = 0
  while (heap.size > 0) {
    if (heap.peekCost() >= bestCost) break
    if (taken >= budget) {
      work.expansions += taken
      return 'budget'
    }
    taken += 1
    const state = heap.pop()
    const node = state >> 2
    const direction = state & 3
    const g = cost[state]
    const here = goals.get(node)
    if (here) {
      for (const goal of here) {
        if (direction === (goal.arrive + 2) % 4) continue
        const total =
          g + goal.extra + (goal.arrive === direction ? 0 : bendCost)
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
      let entered = 0
      for (;;) {
        const ni = ci + DX[turn]
        const nj = cj + DY[turn]
        if (ni < 0 || nj < 0 || ni >= nx || nj >= ny) break
        const from = cj * nx + ci
        const next = nj * nx + ni
        if (nodeBlocked[next]) break
        const edge = turn === 0 || turn === 1 ? from : next
        if (horizontal ? hBlocked[edge] : vBlocked[edge]) break
        if (soft) entered += enter[edge * 4 + turn]
        length += horizontal
          ? Math.abs(xs[ni] - xs[ci])
          : Math.abs(ys[nj] - ys[cj])
        ci = ni
        cj = nj
        const moved = g + length + entered * softCost
        if (turn === direction) {
          // Straight on: one node, no turn, no segment ends here.
          relax(state, next * 4 + turn, moved)
          break
        }
        const short = length < minSegment
        if (short) {
          // A target reached straight along this new segment makes it the
          // last segment, which no turn ends: no short-segment cost.
          const landed = goals.get(next)
          if (landed) {
            for (const goal of landed) {
              if (goal.arrive !== turn) continue
              const total = moved + bendCost + goal.extra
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
            moved + bendCost + (short ? shortSegmentCost : 0),
          )
        }
        if (!short) break
      }
    }
  }
  work.expansions += taken
  if (bestState < 0 || !bestTarget) return 'no-route'
  let first = bestState
  while (parent[first] >= 0) first = parent[first]
  const start = startPort.get(first)
  if (!start) return 'no-route'
  return { state: bestState, landing: bestLanding, target: bestTarget, start }
}

/** The route's corner points, from the source port to the target port. */
function reconstruct(grid: Grid, end: SearchEnd): Array<Point> {
  const { xs, ys, nx } = grid
  const { parent } = scratch
  const at = (node: number): Point => ({
    x: xs[node % nx],
    y: ys[Math.floor(node / nx)],
  })
  const trail: Array<Point> = []
  if (end.landing >= 0) trail.push(at(end.landing))
  for (let state = end.state; state >= 0; state = parent[state]) {
    trail.push(at(state >> 2))
  }
  trail.reverse()
  return simplifyOrthogonal([
    { ...end.start.point },
    ...trail,
    { ...end.target.point },
  ])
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

/**
 * The cheapest orthogonal route from one of `sources` to one of `targets`,
 * with the cause when there is none (`RouteCause`).
 */
export function routeOrthogonal(request: RouteRequest): RouteOutcome {
  work.searches += 1
  const { region } = request
  const soft = request.softCost !== undefined
  const boxes = request.boxes.filter(
    (box) =>
      box.x0 < region.x1 &&
      box.x1 > region.x0 &&
      box.y0 < region.y1 &&
      box.y1 > region.y0,
  )
  const ownIndex = (port: RoutePort) =>
    port.ownBox < 0 ? -1 : boxes.indexOf(request.boxes[port.ownBox])
  const sourcePorts = request.sources.map((port) => ({
    ...port,
    ownBox: ownIndex(port),
  }))
  const targetPorts = request.targets.map((port) => ({
    ...port,
    ownBox: ownIndex(port),
  }))
  // Every box blocks, except in soft mode, where only the end boxes do.
  const hard = new Uint8Array(boxes.length).fill(soft ? 0 : 1)
  for (const port of [...sourcePorts, ...targetPorts]) {
    if (port.ownBox >= 0) hard[port.ownBox] = 1
  }

  const grid = buildGrid(region, boxes, [...sourcePorts, ...targetPorts])
  if (!grid) return { path: null, cause: 'grid-cap' }
  markBlocked(grid, boxes, hard, soft)
  const sources = usablePorts(sourcePorts, boxes, hard, grid, false)
  const targets = usablePorts(targetPorts, boxes, hard, grid, true)
  if (sources.length === 0 || targets.length === 0) {
    return { path: null, cause: 'no-port' }
  }
  const floor = crossingFloor(
    grid,
    targets.map(({ node, entered }) => ({ node, count: entered })),
    soft,
  )
  if (sources.every(({ node }) => floor[node] >= FAR)) {
    return { path: null, cause: 'unreachable' }
  }
  const end = search(grid, sources, targets, floor, request)
  if (typeof end === 'string') return { path: null, cause: end }
  return { path: reconstruct(grid, end), cause: 'found' }
}
