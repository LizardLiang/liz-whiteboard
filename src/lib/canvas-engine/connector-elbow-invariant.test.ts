// src/lib/canvas-engine/connector-elbow-invariant.test.ts
// The elbow routing invariant over thousands of random layouts.
//
// A seeded generator builds each layout: 2 to 12 shapes of mixed kinds and
// sizes, sometimes a container drawn round some of them, and one elbow
// connector whose ends are anchored to a random side, left unanchored, or
// free. Some layouts use the container itself as the source end, so shapes
// sit inside an end rect. The connector is resolved through `connectorPathOf`,
// exactly as the renderer does. A failure prints the seed and the layout,
// ready to paste in as a fixture.
//
// The first test checks every layout:
//   - a clean route (`planElbow` kind 'clean') breaks no rule of
//     `elbowViolations`;
//   - every other layout has a cause the test confirms on its own: the end
//     rects overlap, or every port of one end has its stub blocked by a shape
//     the line must avoid (or by the other end), or the router reports that
//     the grid went over its size cap;
//   - a 'crossing' route keeps every rule except the obstacle crossings, and
//     it never enters an end box outside that end's stub.
//
// The second test checks short S-steps (`elbowShortJogs`). For each layout it
// runs the router again in the region `routeElbow` used, with every interior
// segment shorter than `ELBOW_MIN_SEGMENT` forbidden. That search covers the
// whole grid, so when it finds nothing, no route on the grid avoids a short
// segment. When it finds a route, the route `routeElbow` returns must have no
// short S-step. A layout with no clean route needs a confirmed cause, as in
// the first test.
import { describe, expect, it } from 'vitest'
import {
  ELBOW_MIN_SEGMENT,
  ELBOW_REGION_MARGIN,
  ELBOW_REGION_WIDENED,
  planElbow,
  searchElbow,
} from './connector-geometry'
import { connectorPathOf, elbowObstacles, endpointGeometry } from './hit-test'
import { DEFAULT_ELEMENT_STYLE, sceneFrom } from './scene'
import type { ElbowPlan, EndpointGeometry } from './connector-geometry'
import type { WorldRect } from './hit-test'
import type {
  CanvasElement,
  CanvasElementKind,
  ConnectorAttach,
  ConnectorEndpoint,
} from './scene'
import {
  elbowShortJogs,
  elbowViolations,
  endRect,
  everyPortBlocked,
  holds,
} from '@/test/elbow-route-checks'

const LAYOUTS = 2400
const SEED = 20261201

/** mulberry32: a small, fast, seeded generator. */
function generator(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(items: ReadonlyArray<T>): T =>
      items[Math.floor(next() * items.length)],
  }
}

const KINDS: ReadonlyArray<CanvasElementKind> = [
  'rectangle',
  'rectangle',
  'ellipse',
  'diamond',
  'triangle',
  'text',
]

function shape(
  id: string,
  kind: CanvasElementKind,
  rect: WorldRect,
  zIndex: number,
  cornerRadius: number,
): CanvasElement {
  return {
    id,
    kind,
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    rotation: 0,
    zIndex,
    text: null,
    style: { ...DEFAULT_ELEMENT_STYLE, cornerRadius },
  }
}

function randomAttach(rand: ReturnType<typeof generator>): ConnectorAttach {
  const along = rand.next() < 0.4 ? 0.5 : 0.1 + rand.next() * 0.8
  switch (rand.int(0, 3)) {
    case 0:
      return { x: along, y: 0 }
    case 1:
      return { x: 1, y: along }
    case 2:
      return { x: along, y: 1 }
    default:
      return { x: 0, y: along }
  }
}

function describeLayout(elements: Array<CanvasElement>): string {
  return JSON.stringify(
    elements.map((e) => ({
      id: e.id,
      kind: e.kind,
      x: e.x,
      y: e.y,
      width: e.width,
      height: e.height,
      cornerRadius: e.style.cornerRadius,
      connector: e.connector,
    })),
  )
}

function layout(seed: number): Array<CanvasElement> {
  const rand = generator(seed)
  const count = rand.int(2, 12)
  const elements: Array<CanvasElement> = []
  for (let i = 0; i < count; i += 1) {
    const rect = {
      x: rand.int(0, 1400),
      y: rand.int(0, 1000),
      width: rand.int(40, 260),
      height: rand.int(30, 180),
    }
    elements.push(
      shape(`s${i}`, rand.pick(KINDS), rect, i, rand.next() < 0.5 ? 8 : 0),
    )
  }
  let source = elements[0]
  const target = elements[rand.int(1, count - 1)]

  if (rand.next() < 0.4) {
    // A container round the source and, sometimes, the target and others.
    const members = elements.filter(
      (e) =>
        e === source || (e === target ? rand.next() < 0.5 : rand.next() < 0.3),
    )
    const pad = rand.int(20, 80)
    const x0 = Math.min(...members.map((e) => e.x)) - pad
    const y0 = Math.min(...members.map((e) => e.y)) - pad
    const x1 = Math.max(...members.map((e) => e.x + e.width)) + pad
    const y1 = Math.max(...members.map((e) => e.y + e.height)) + pad
    const container = shape(
      'container',
      'rectangle',
      { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
      -10,
      0,
    )
    elements.push(container)
    // Sometimes the container is the source end, with shapes inside it.
    if (!members.includes(target) && rand.next() < 0.35) source = container
  }

  const end = (element: CanvasElement): ConnectorEndpoint => {
    const roll = rand.next()
    if (roll < 0.15) {
      return {
        kind: 'point',
        point: { x: rand.int(-100, 1700), y: rand.int(-100, 1300) },
      }
    }
    return roll < 0.55
      ? { kind: 'element', elementId: element.id, attach: randomAttach(rand) }
      : { kind: 'element', elementId: element.id }
  }
  elements.push({
    ...shape('line', 'connector', { x: 0, y: 0, width: 1, height: 1 }, 100, 0),
    connector: { source: end(source), target: end(target), routing: 'elbow' },
  })
  return elements
}

/** Every shape the line must avoid: not an end and not a container of an end. */
function mustAvoid(
  elements: Array<CanvasElement>,
  link: NonNullable<CanvasElement['connector']>,
): Array<WorldRect> {
  const ids = [link.source, link.target].map((end) =>
    end.kind === 'element' ? end.elementId : null,
  )
  const areas: Array<WorldRect> = [link.source, link.target].map((end) => {
    if (end.kind === 'point') {
      return { x: end.point.x, y: end.point.y, width: 0, height: 0 }
    }
    const e = elements.find((candidate) => candidate.id === end.elementId)!
    return { x: e.x, y: e.y, width: e.width, height: e.height }
  })
  const rectEnds = areas.filter((_, i) => ids[i] !== null)
  return elements
    .filter((e) => !e.connector && !ids.includes(e.id))
    .map((e) => ({ x: e.x, y: e.y, width: e.width, height: e.height }))
    .filter((rect) => !areas.some((area) => holds(rect, area)))
    .filter((rect) => !rectEnds.some((area) => holds(area, rect)))
}

/**
 * Why `plan` has no clean route, confirmed without the router, or null when
 * no accepted cause applies. The router's own report is taken only for the
 * grid size cap.
 */
function confirmedCause(
  plan: ElbowPlan,
  source: EndpointGeometry,
  target: EndpointGeometry,
  avoid: ReadonlyArray<WorldRect>,
): string | null {
  if ('rect' in source && 'rect' in target) {
    const a = source.rect
    const b = target.rect
    if (
      a.x < b.x + b.width &&
      a.x + a.width > b.x &&
      a.y < b.y + b.height &&
      a.y + a.height > b.y
    ) {
      return 'ends overlap'
    }
  }
  const ends: Array<[string, EndpointGeometry, EndpointGeometry]> = [
    ['source', source, target],
    ['target', target, source],
  ]
  for (const [name, end, other] of ends) {
    const blockers = 'rect' in other ? [...avoid, endRect(other)] : avoid
    if (everyPortBlocked(end, blockers)) return `every ${name} port blocked`
  }
  if (plan.cause === 'grid-cap') return 'grid over the size cap'
  return null
}

/**
 * The problems of a layout with no clean route: no confirmed cause, or a
 * crossing route that breaks a rule other than crossing an obstacle.
 */
function fallbackProblems(
  plan: ElbowPlan,
  source: EndpointGeometry,
  target: EndpointGeometry,
  avoid: ReadonlyArray<WorldRect>,
): Array<string> {
  const cause = confirmedCause(plan, source, target, avoid)
  if (!cause) {
    return [`no accepted cause (router: ${plan.kind}, ${plan.cause})`]
  }
  if (plan.kind !== 'crossing') return []
  return elbowViolations(plan.path, source, target, avoid).filter(
    (problem) => !/ enters obstacle \d+$/.test(problem),
  )
}

describe('elbow routing invariant', () => {
  it(`holds on ${LAYOUTS} random layouts (seed ${SEED})`, () => {
    const kinds = { clean: 0, crossing: 0, plain: 0 }
    const causes = new Map<string, number>()
    const failures: Array<string> = []
    for (let n = 0; n < LAYOUTS; n += 1) {
      const seed = SEED + n
      const elements = layout(seed)
      const scene = sceneFrom(elements)
      const line = scene.byId.get('line')!
      const link = line.connector!
      const source = endpointGeometry(scene, link.source)!
      const target = endpointGeometry(scene, link.target)!
      const plan = planElbow(
        source,
        target,
        elbowObstacles(scene, link, source, target),
      )
      kinds[plan.kind] += 1
      const path = connectorPathOf(scene, line)
      const avoid = mustAvoid(elements, link)
      const problems =
        JSON.stringify(path) === JSON.stringify(plan.path)
          ? []
          : ['connectorPathOf differs from planElbow']
      if (plan.kind === 'clean') {
        problems.push(...elbowViolations(path, source, target, avoid))
      } else {
        const label = `${plan.kind}: ${confirmedCause(plan, source, target, avoid)}`
        causes.set(label, (causes.get(label) ?? 0) + 1)
        problems.push(...fallbackProblems(plan, source, target, avoid))
      }
      if (problems.length > 0 && failures.length < 5) {
        failures.push(
          `seed ${seed}: ${problems.join('; ')}\npath ${JSON.stringify(path)}\nlayout ${describeLayout(elements)}`,
        )
      }
    }
    console.info(
      `elbow invariant, seed ${SEED}: ${kinds.clean} clean, ${kinds.crossing} crossing, ${kinds.plain} plain of ${LAYOUTS}; causes ${JSON.stringify([...causes])}`,
    )
    expect(failures).toEqual([])
    // Most random layouts must have a clean route, or the check proves little.
    expect(kinds.clean).toBeGreaterThan(LAYOUTS * 0.6)
  })

  it(`has no short S-step where a route without one exists (${LAYOUTS} layouts)`, () => {
    let routed = 0
    let cleanPossible = 0
    let unavoidable = 0
    let failed = 0
    const failures: Array<string> = []
    for (let n = 0; n < LAYOUTS; n += 1) {
      const seed = SEED + n
      const elements = layout(seed)
      const scene = sceneFrom(elements)
      const link = scene.byId.get('line')!.connector!
      const source = endpointGeometry(scene, link.source)!
      const target = endpointGeometry(scene, link.target)!
      const obstacles = elbowObstacles(scene, link, source, target)
      const plan = planElbow(source, target, obstacles)
      if (plan.kind !== 'clean') {
        const problems = fallbackProblems(
          plan,
          source,
          target,
          mustAvoid(elements, link),
        )
        if (problems.length === 0) continue
        failed += 1
        if (failures.length < 5) {
          failures.push(
            `seed ${seed}: ${problems.join('; ')}\nlayout ${describeLayout(elements)}`,
          )
        }
        continue
      }
      const route = plan.path!
      routed += 1
      const jogs = elbowShortJogs(route, ELBOW_MIN_SEGMENT)
      // routeElbow keeps the narrow region's route whenever that region has one.
      const margin = searchElbow(source, target, obstacles, ELBOW_REGION_MARGIN)
        ? ELBOW_REGION_MARGIN
        : ELBOW_REGION_WIDENED
      const clean = searchElbow(source, target, obstacles, margin, Infinity)
      if (!clean) {
        if (jogs.length > 0) unavoidable += 1
        continue
      }
      cleanPossible += 1
      const problems = [
        ...jogs,
        ...elbowShortJogs(clean, ELBOW_MIN_SEGMENT).map(
          (jog) => `the search without short segments returned ${jog}`,
        ),
      ]
      if (problems.length === 0) continue
      failed += 1
      if (failures.length < 5) {
        failures.push(
          `seed ${seed}: ${problems.join('; ')}\npath ${JSON.stringify(route)}\nwithout a short segment ${JSON.stringify(clean)}\nlayout ${describeLayout(elements)}`,
        )
      }
    }
    console.info(
      `elbow short S-steps: ${routed} routed, ${cleanPossible} could avoid every short segment, ${failed} of those have an S-step, ${unavoidable} have an S-step no grid route avoids`,
    )
    expect(failures).toEqual([])
  })
})
