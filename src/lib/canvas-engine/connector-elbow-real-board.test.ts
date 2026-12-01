// src/lib/canvas-engine/connector-elbow-real-board.test.ts
// Every elbow connector on a board copied from user data routes clean.
//
// The layout is a copy of every shape and all 11 elbow connectors of that
// board (a flow chart on the left, a module map in a container on the right).
// Each connector is resolved through `connectorPathOf`, as the renderer does.
// Each route must keep the elbow invariant (`elbowViolations`) and must have
// no short S-step (`elbowShortJogs`). e3 and e4 end on the top face of `calcL`
// close to its corners; the last test checks that each enters `calcL`
// straight down with no sideways step shorter than a stub above it.
import { describe, expect, it } from 'vitest'
import { ELBOW_MIN_SEGMENT } from './connector-geometry'
import { connectorPathOf, endpointGeometry } from './hit-test'
import { DEFAULT_ELEMENT_STYLE, sceneFrom } from './scene'
import type { Point } from './camera'
import type { WorldRect } from './hit-test'
import type { CanvasElement, CanvasElementKind, ConnectorAttach } from './scene'
import {
  elbowShortJogs,
  elbowViolations,
  holds,
} from '@/test/elbow-route-checks'

/** id, kind, x, y, width, height, zIndex */
type ShapeRow = [
  string,
  CanvasElementKind,
  number,
  number,
  number,
  number,
  number,
]

const SHAPES: ReadonlyArray<ShapeRow> = [
  ['area', 'rectangle', 1800, 460, 760, 830, -10],
  ['title', 'text', 300, -60, 700, 50, 0],
  ['sched', 'ellipse', 450, 40, 300, 80, 1],
  ['d1', 'diamond', 430, 170, 340, 140, 2],
  ['skip', 'rectangle', 870, 200, 240, 80, 3],
  ['pull', 'rectangle', 400, 360, 400, 120, 4],
  ['write', 'rectangle', 400, 520, 400, 80, 5],
  ['d2', 'diamond', 450, 640, 300, 130, 6],
  ['r1', 'rectangle', 150, 830, 270, 90, 7],
  ['r2', 'rectangle', 465, 830, 270, 90, 8],
  ['r3', 'rectangle', 780, 830, 270, 90, 9],
  ['calcL', 'rectangle', 400, 978.31, 400, 90, 10],
  ['d3', 'diamond', 450, 1120, 300, 130, 11],
  ['push', 'rectangle', 400, 1300, 400, 110, 12],
  ['rec', 'rectangle', 400, 1450, 400, 70, 13],
  ['end', 'ellipse', 500, 1570, 200, 60, 14],
  ['nopush', 'rectangle', 870, 1145, 240, 80, 15],
  ['t1', 'text', 790, 205, 60, 30, 16],
  ['t2', 'text', 615, 315, 60, 30, 17],
  ['t3', 'text', 790, 1150, 60, 30, 18],
  ['t4', 'text', 615, 1255, 60, 30, 19],
  ['done', 'rectangle', 1200, 830, 340, 110, 20],
  ['why', 'rectangle', 1200, 360, 340, 200, 21],
  ['risk', 'rectangle', -260, 1280, 560, 150, 22],
  ['tbd', 'rectangle', 1200, 1280, 340, 150, 23],
  ['title2', 'text', 1900, -60, 800, 50, 42],
  ['pm2', 'rectangle', 1980, 40, 400, 80, 43],
  ['loop', 'rectangle', 1980, 170, 400, 100, 44],
  ['pool', 'rectangle', 1980, 320, 400, 80, 45],
  ['lock', 'rectangle', 1980, 520, 400, 80, 46],
  ['lbl1', 'text', 1840, 630, 400, 30, 47],
  ['s1', 'rectangle', 1850, 670, 210, 100, 48],
  ['s2', 'rectangle', 2090, 670, 210, 100, 49],
  ['c1', 'rectangle', 2330, 670, 210, 100, 50],
  ['each', 'rectangle', 1980, 810, 400, 60, 51],
  ['calc', 'rectangle', 1980, 910, 400, 70, 52],
  ['lbl3', 'text', 1840, 1010, 560, 30, 53],
  ['p1', 'rectangle', 1850, 1050, 210, 70, 54],
  ['p2', 'rectangle', 2090, 1050, 210, 70, 55],
  ['pc', 'rectangle', 2330, 1050, 210, 70, 56],
  ['step4', 'rectangle', 1980, 1170, 400, 80, 57],
  ['mB', 'rectangle', 2620, 460, 220, 90, 58],
  ['mC', 'rectangle', 2620, 590, 220, 90, 59],
  ['n1', 'rectangle', 2920, 40, 440, 130, 60],
  ['n2', 'rectangle', 2920, 460, 440, 170, 61],
  ['n3', 'rectangle', 2920, 670, 440, 130, 62],
  ['n4', 'rectangle', 2920, 840, 440, 150, 63],
  ['n5', 'rectangle', 2920, 1030, 440, 110, 64],
]

/** id, source id, target id, source attach, target attach */
type ConnectorRow = [
  string,
  string,
  string,
  ConnectorAttach | undefined,
  ConnectorAttach | undefined,
]

const CONNECTORS: ReadonlyArray<ConnectorRow> = [
  ['e1', 'd2', 'r1', undefined, undefined],
  ['e2', 'd2', 'r3', undefined, undefined],
  ['e3', 'r1', 'calcL', undefined, { x: 0.10071511598505012, y: 0 }],
  ['e4', 'r3', 'calcL', undefined, { x: 0.9479794238438336, y: 0 }],
  ['e5', 'nopush', 'rec', undefined, undefined],
  ['e6', 'pool', 'mB', undefined, undefined],
  ['e7', 'pool', 'mC', undefined, undefined],
  ['e8', 'lock', 's1', undefined, undefined],
  [
    'e9',
    'c1',
    'each',
    { x: 0.5049195859395652, y: 1 },
    { x: 1, y: 0.5035601231015449 },
  ],
  [
    'e10',
    'calc',
    'p1',
    { x: 0, y: 0.563055503445074 },
    { x: 0, y: 0.5762623378962287 },
  ],
  ['e11', 'pc', 'step4', undefined, undefined],
]

function element(
  id: string,
  kind: CanvasElementKind,
  rect: WorldRect,
  zIndex: number,
): CanvasElement {
  return {
    id,
    kind,
    ...rect,
    rotation: 0,
    zIndex,
    text: null,
    style: { ...DEFAULT_ELEMENT_STYLE },
  }
}

function board(): Array<CanvasElement> {
  const elements = SHAPES.map(([id, kind, x, y, width, height, zIndex]) =>
    element(id, kind, { x, y, width, height }, zIndex),
  )
  CONNECTORS.forEach(([id, source, target, sourceAttach, targetAttach], i) => {
    elements.push({
      ...element(id, 'connector', { x: 0, y: 0, width: 1, height: 1 }, 100 + i),
      connector: {
        source: {
          kind: 'element',
          elementId: source,
          ...(sourceAttach ? { attach: sourceAttach } : {}),
        },
        target: {
          kind: 'element',
          elementId: target,
          ...(targetAttach ? { attach: targetAttach } : {}),
        },
        routing: 'elbow',
      },
    })
  })
  return elements
}

function rectOf(e: CanvasElement): WorldRect {
  return { x: e.x, y: e.y, width: e.width, height: e.height }
}

const scene = sceneFrom(board())

/**
 * Every shape a connector must avoid: not an end, not a container of an end,
 * and not a shape inside an end.
 */
function mustAvoid(sourceId: string, targetId: string): Array<WorldRect> {
  const ends = [sourceId, targetId].map((id) => rectOf(scene.byId.get(id)!))
  return scene.elements
    .filter((e) => !e.connector && e.id !== sourceId && e.id !== targetId)
    .map(rectOf)
    .filter((rect) => !ends.some((end) => holds(rect, end) || holds(end, rect)))
}

function pathOf(id: string): ReadonlyArray<Point> | null {
  return connectorPathOf(scene, scene.byId.get(id)!)
}

describe('elbow routing on a real board', () => {
  it.each(CONNECTORS)(
    '%s (%s to %s) routes clean',
    (id, sourceId, targetId) => {
      const link = scene.byId.get(id)!.connector!
      const source = endpointGeometry(scene, link.source)!
      const target = endpointGeometry(scene, link.target)!
      const path = pathOf(id)
      expect(
        elbowViolations(path, source, target, mustAvoid(sourceId, targetId)),
      ).toEqual([])
      expect(elbowShortJogs(path, ELBOW_MIN_SEGMENT)).toEqual([])
    },
  )

  it.each(['e3', 'e4'])(
    '%s enters the top of calcL straight down with no sideways step above it',
    (id) => {
      const path = pathOf(id)!
      const calcL = scene.byId.get('calcL')!
      const end = path[path.length - 1]
      const beforeEnd = path[path.length - 2]
      expect(end.y).toBeCloseTo(calcL.y)
      expect(beforeEnd.x).toBe(end.x)
      expect(beforeEnd.y).toBeLessThan(end.y)
      // The segment before the last one ends where the line turns down into
      // calcL. When it is horizontal, it must be no shorter than a stub.
      const turn = path[path.length - 3]
      expect(
        Math.abs(beforeEnd.x - turn.x) + Math.abs(beforeEnd.y - turn.y),
      ).toBeGreaterThanOrEqual(ELBOW_MIN_SEGMENT)
    },
  )
})
