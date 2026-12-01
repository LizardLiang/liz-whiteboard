// src/lib/canvas-engine/connector-elbow-invariant.test.ts
// The elbow routing invariant over thousands of random layouts.
//
// A seeded generator builds each layout: 2 to 12 shapes of mixed kinds and
// sizes, sometimes a container drawn round some of them, and one elbow
// connector whose ends are anchored to a random side or left unanchored. The
// connector is resolved through `connectorPathOf`, exactly as the renderer
// does. Whenever the router finds a route, `elbowViolations` must report
// nothing for it. A failure prints the seed and the layout, ready to paste in
// as a fixture.
//
// The second test checks short S-steps (`elbowShortJogs`). For each layout it
// runs the router again in the region `routeElbow` used, with every interior
// segment shorter than `ELBOW_MIN_SEGMENT` forbidden. That search covers the
// whole grid, so when it finds nothing, no route on the grid avoids a short
// segment. When it finds a route, the route `routeElbow` returns must have no
// short S-step.
import { describe, expect, it } from 'vitest'
import {
  ELBOW_MIN_SEGMENT,
  ELBOW_REGION_MARGIN,
  ELBOW_REGION_WIDENED,
  rectContainsRect,
  routeElbow,
  searchElbow,
} from './connector-geometry'
import { connectorPathOf, elbowObstacles, endpointGeometry } from './hit-test'
import { DEFAULT_ELEMENT_STYLE, sceneFrom } from './scene'
import type { WorldRect } from './hit-test'
import type {
  CanvasElement,
  CanvasElementKind,
  ConnectorAttach,
  ConnectorEndpoint,
} from './scene'
import { elbowShortJogs, elbowViolations } from '@/test/elbow-route-checks'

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
  const source = elements[0]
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
    elements.push(
      shape(
        'container',
        'rectangle',
        { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
        -10,
        0,
      ),
    )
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
  return elements
    .filter((e) => !e.connector && !ids.includes(e.id))
    .map((e) => ({ x: e.x, y: e.y, width: e.width, height: e.height }))
    .filter((rect) => !areas.some((area) => rectContainsRect(rect, area)))
}

describe('elbow routing invariant', () => {
  it(`holds on ${LAYOUTS} random layouts (seed ${SEED})`, () => {
    let routed = 0
    const failures: Array<string> = []
    for (let n = 0; n < LAYOUTS; n += 1) {
      const seed = SEED + n
      const elements = layout(seed)
      const scene = sceneFrom(elements)
      const line = scene.byId.get('line')!
      const link = line.connector!
      const source = endpointGeometry(scene, link.source)!
      const target = endpointGeometry(scene, link.target)!
      const route = routeElbow(
        source,
        target,
        elbowObstacles(scene, link, source, target),
      )
      if (!route) continue
      routed += 1
      const path = connectorPathOf(scene, line)
      const problems = [
        ...(JSON.stringify(path) === JSON.stringify(route)
          ? []
          : ['connectorPathOf differs from routeElbow']),
        ...elbowViolations(path, source, target, mustAvoid(elements, link)),
      ]
      if (problems.length > 0 && failures.length < 5) {
        failures.push(
          `seed ${seed}: ${problems.join('; ')}\npath ${JSON.stringify(path)}\nlayout ${describeLayout(elements)}`,
        )
      }
    }
    console.info(
      `elbow invariant: ${routed} of ${LAYOUTS} layouts routed, seed ${SEED}`,
    )
    expect(failures).toEqual([])
    // Most random layouts must have a route, or the check above proves little.
    expect(routed).toBeGreaterThan(LAYOUTS * 0.6)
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
      const route = routeElbow(source, target, obstacles)
      if (!route) continue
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
