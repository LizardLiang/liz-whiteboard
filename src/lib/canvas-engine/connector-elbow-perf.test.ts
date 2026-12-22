// src/lib/canvas-engine/connector-elbow-perf.test.ts
// How much routing work one frame of elbow connectors does on a large board:
// 500 shapes and 100 elbow connectors, every connector resolved once through
// `connectorPathOf`.
//
// The asserts count work, not time:
//   - warm (nothing moved, same scene): the router runs 0 times;
//   - drag (one shape moved): the router runs only for connectors whose
//     widened search region meets the moved shape, before or after the move;
//   - an unreachable target: the clean searches stop before A* (the target
//     is unreachable), and the whole plan, soft search included, takes no
//     more states than one search's budget. The budget itself applies to
//     each `routeOrthogonal` call; a plan runs at most four.
// Wall times are printed for information only.
import { describe, expect, it } from 'vitest'
import {
  ELBOW_CLEARANCE,
  elbowSearchRegion,
  planElbow,
} from './connector-geometry'
import {
  ROUTE_EXPANSION_BUDGET,
  resetRouteWork,
  routeWork,
} from './elbow-router'
import { connectorPathOf, endpointGeometry } from './hit-test'
import { DEFAULT_ELEMENT_STYLE, sceneFrom, updateElement } from './scene'
import type { WorldRect } from './hit-test'
import type { CanvasElement, ConnectorEndpoint, Scene } from './scene'
import { elbowCrossings } from '@/test/elbow-route-checks'

const COLUMNS = 25
const ROWS = 20
const CONNECTORS = 100

function board(): Scene {
  let state = 7
  const random = () => {
    state = (state * 48271) % 2147483647
    return state / 2147483647
  }
  const elements: Array<CanvasElement> = []
  for (let row = 0; row < ROWS; row += 1) {
    for (let column = 0; column < COLUMNS; column += 1) {
      elements.push({
        id: `s${row}-${column}`,
        kind: 'rectangle',
        x: column * 240 + Math.floor(random() * 40),
        y: row * 180 + Math.floor(random() * 40),
        width: 120 + Math.floor(random() * 40),
        height: 70 + Math.floor(random() * 30),
        rotation: 0,
        zIndex: elements.length,
        text: null,
        style: DEFAULT_ELEMENT_STYLE,
      })
    }
  }
  for (let n = 0; n < CONNECTORS; n += 1) {
    const row = Math.floor(random() * ROWS)
    const column = Math.floor(random() * COLUMNS)
    const row2 = Math.min(
      ROWS - 1,
      Math.max(0, row + Math.floor(random() * 7) - 3),
    )
    const column2 = Math.min(
      COLUMNS - 1,
      Math.max(0, column + 1 + Math.floor(random() * 3)),
    )
    const end = (id: string): ConnectorEndpoint =>
      random() < 0.5
        ? { kind: 'element', elementId: id }
        : { kind: 'element', elementId: id, attach: { x: 1, y: 0.5 } }
    elements.push({
      id: `c${n}`,
      kind: 'connector',
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      rotation: 0,
      zIndex: elements.length,
      text: null,
      style: DEFAULT_ELEMENT_STYLE,
      connector: {
        source: end(`s${row}-${column}`),
        target: end(`s${row2}-${column2}`),
        routing: 'elbow',
      },
    })
  }
  return sceneFrom(elements)
}

/** One frame: every connector resolved once. Returns the ids that ran the router. */
function frame(scene: Scene): { ms: number; routed: Set<string> } {
  const routed = new Set<string>()
  const start = performance.now()
  for (const element of scene.elements) {
    if (!element.connector) continue
    const before = routeWork().searches
    connectorPathOf(scene, element)
    if (routeWork().searches > before) routed.add(element.id)
  }
  return { ms: performance.now() - start, routed }
}

/** Does `b`, grown by the route clearance as an obstacle is, meet `a`? */
function meets(a: WorldRect, b: WorldRect): boolean {
  const c = ELBOW_CLEARANCE
  return (
    a.x < b.x + b.width + c &&
    a.x + a.width > b.x - c &&
    a.y < b.y + b.height + c &&
    a.y + a.height > b.y - c
  )
}

describe('elbow routing work', () => {
  it('500 shapes and 100 elbow connectors: a warm frame runs no search, a drag frame reruns only the touched routes', () => {
    const scene = board()
    resetRouteWork()
    const cold = frame(scene)
    const coldWork = routeWork()

    resetRouteWork()
    const warm = frame(scene)
    expect(routeWork().searches).toBe(0)
    expect(warm.routed.size).toBe(0)

    const id = 's10-12'
    const old = scene.byId.get(id)!
    const moved = updateElement(scene, id, { x: 12 * 240 + 30 })
    const now = moved.byId.get(id)!
    // A connector can change only when the moved shape meets its widened
    // search region, before or after the move.
    const touched = new Set<string>()
    for (const element of moved.elements) {
      const link = element.connector
      if (!link) continue
      const source = endpointGeometry(moved, link.source)!
      const target = endpointGeometry(moved, link.target)!
      const region = elbowSearchRegion(source, target)
      if (meets(region, old) || meets(region, now)) touched.add(element.id)
    }
    resetRouteWork()
    const drag = frame(moved)
    const dragWork = routeWork()
    expect(touched.size).toBeGreaterThan(0)
    expect([...drag.routed].filter((c) => !touched.has(c))).toEqual([])

    console.info(
      `elbow routing, 500 shapes / 100 elbows: cold ${cold.ms.toFixed(1)} ms (${coldWork.searches} searches, ${coldWork.expansions} expansions), warm ${warm.ms.toFixed(2)} ms (0 searches), one-shape drag ${drag.ms.toFixed(1)} ms (${drag.routed.size} of ${touched.size} touched connectors rerouted, ${dragWork.searches} searches, ${dragWork.expansions} expansions)`,
    )
  })

  it(`an unreachable target stays within the search budget (${ROUTE_EXPANSION_BUDGET} expansions)`, () => {
    // The target sits inside a closed ring of walls, far enough out that
    // every stub is clear, among 150 small shapes.
    const ring: Array<WorldRect> = [
      { x: 1900, y: 1900, width: 300, height: 20 },
      { x: 1900, y: 2180, width: 300, height: 20 },
      { x: 1900, y: 1900, width: 20, height: 300 },
      { x: 2180, y: 1900, width: 20, height: 300 },
    ]
    const obstacles = [...ring]
    let seed = 5
    const random = () => {
      seed = (seed * 48271) % 2147483647
      return seed / 2147483647
    }
    while (obstacles.length < 150) {
      obstacles.push({
        x: Math.floor(random() * 1800),
        y: Math.floor(random() * 1800),
        width: 20 + Math.floor(random() * 20),
        height: 20 + Math.floor(random() * 20),
      })
    }
    const source = { rect: { x: 0, y: 0, width: 100, height: 100 } }
    const target = { rect: { x: 2000, y: 2000, width: 100, height: 100 } }
    resetRouteWork()
    const start = performance.now()
    const plan = planElbow(source, target, obstacles)
    const ms = performance.now() - start
    const work = routeWork()
    console.info(
      `unreachable target: ${ms.toFixed(1)} ms, ${work.searches} searches, ${work.expansions} expansions, plan ${plan.kind} (${plan.cause})`,
    )
    expect(plan.cause).toBe('unreachable')
    expect(work.expansions).toBeLessThanOrEqual(ROUTE_EXPANSION_BUDGET)
    // The line crosses one wall of the ring and nothing else.
    expect(plan.kind).toBe('crossing')
    expect(elbowCrossings(plan.path!, obstacles)).toHaveLength(1)
  })
})
