// src/lib/canvas-engine/connector-elbow-routing.test.ts
// Elbow routing around the two end rects and around third elements.
//
// The board fixtures are stored coordinates from a user board. They check
// that a legacy elbow stays out of an area that holds neither end, that an
// anchored elbow whose ends both face left stays out of its target, and that
// a legacy elbow stays out of both of its end boxes. The group 'when no clean
// route exists' checks that the line then crosses the fewest shapes it can.
import { describe, expect, it } from 'vitest'
import {
  ELBOW_SOFT_COST,
  connectorPath,
  planElbow,
  routeElbow,
} from './connector-geometry'
import { connectorPathOf, elbowObstacles } from './hit-test'
import { DEFAULT_ELEMENT_STYLE, sceneFrom } from './scene'
import type { EndpointGeometry } from './connector-geometry'
import type { WorldRect } from './hit-test'
import type {
  CanvasConnectorRouting,
  CanvasElement,
  ConnectorAnchor,
  ConnectorAttach,
  Scene,
} from './scene'
import {
  elbowCrossings,
  elbowViolations,
  holds,
} from '@/test/elbow-route-checks'

function rectEnd(rect: WorldRect, attach?: ConnectorAttach): EndpointGeometry {
  return attach ? { rect, attach } : { rect }
}

function r(x: number, y: number, width: number, height: number): WorldRect {
  return { x, y, width, height }
}

const SIDE: Record<ConnectorAnchor, ConnectorAttach> = {
  top: { x: 0.5, y: 0 },
  right: { x: 1, y: 0.5 },
  bottom: { x: 0.5, y: 1 },
  left: { x: 0, y: 0.5 },
}

// ── the board's stored geometry ─────────────────────────────────────────────
const POOL = r(1980, 320, 400, 80) // 工作池
const MEMBER_B = r(2620, 460, 220, 90) // 會員B
const MEMBER_C = r(2620, 590, 220, 90) // 會員C
const AREA = r(1800, 460, 760, 830) // the area rectangle, zIndex -10
const CALC = r(1980, 910, 400, 70) // 計算
const SHOPEE = r(1850, 1050, 210, 70) // 推送蝦皮店1
const COUPANG = r(2330, 1050, 210, 70) // Coupang推送
const STEP_4 = r(1980, 1170, 400, 80) // "4."

const CALC_ATTACH: ConnectorAttach = { x: 0, y: 0.563055503445074 }
const SHOPEE_ATTACH: ConnectorAttach = { x: 0, y: 0.5762623378962287 }
const CALC_Y = CALC.y + CALC.height * CALC_ATTACH.y
const SHOPEE_Y = SHOPEE.y + SHOPEE.height * SHOPEE_ATTACH.y

function el(
  id: string,
  rect: WorldRect,
  zIndex: number,
  patch: Partial<CanvasElement> = {},
): CanvasElement {
  return {
    id,
    kind: 'rectangle',
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    rotation: 0,
    zIndex,
    text: null,
    style: { ...DEFAULT_ELEMENT_STYLE, cornerRadius: 0 },
    ...patch,
  }
}

function conn(
  id: string,
  source: { id: string; attach?: ConnectorAttach },
  target: { id: string; attach?: ConnectorAttach },
  routing: CanvasConnectorRouting,
  zIndex: number,
): CanvasElement {
  return el(id, r(0, 0, 1, 1), zIndex, {
    kind: 'connector',
    connector: {
      source: {
        kind: 'element',
        elementId: source.id,
        ...(source.attach ? { attach: source.attach } : {}),
      },
      target: {
        kind: 'element',
        elementId: target.id,
        ...(target.attach ? { attach: target.attach } : {}),
      },
      routing,
    },
  })
}

const SHAPES: Array<CanvasElement> = [
  el('area', AREA, -10),
  el('pool', POOL, 1),
  el('memberB', MEMBER_B, 2),
  el('memberC', MEMBER_C, 3),
  el('calc', CALC, 4),
  el('shopee', SHOPEE, 5),
  el('coupang', COUPANG, 6),
  el('step4', STEP_4, 7),
]

const BOARD = sceneFrom([
  ...SHAPES,
  conn('poolB', { id: 'pool' }, { id: 'memberB' }, 'elbow', 8),
  conn('poolC', { id: 'pool' }, { id: 'memberC' }, 'elbow', 9),
  conn(
    'calcShopee',
    { id: 'calc', attach: CALC_ATTACH },
    { id: 'shopee', attach: SHOPEE_ATTACH },
    'elbow',
    10,
  ),
  conn('coupang4', { id: 'coupang' }, { id: 'step4' }, 'elbow', 11),
])

/**
 * Every non-connector rect in `scene` except the ends, containers of an end,
 * and shapes inside an end.
 */
function mustAvoid(scene: Scene, connector: CanvasElement): Array<WorldRect> {
  const link = connector.connector!
  const ids = [link.source, link.target].map((end) =>
    end.kind === 'element' ? end.elementId : null,
  )
  const ends = ids
    .map((id) => (id ? scene.byId.get(id) : undefined))
    .filter((end): end is CanvasElement => end !== undefined)
  return scene.elements
    .filter((e) => !e.connector && !ids.includes(e.id))
    .filter((e) => !ends.some((end) => holds(e, end) || holds(end, e)))
    .map((e) => r(e.x, e.y, e.width, e.height))
}

/** The violations of `path` other than crossing one of the obstacles. */
function structuralViolations(
  path: ReadonlyArray<{ x: number; y: number }> | null,
  s: EndpointGeometry,
  t: EndpointGeometry,
  obstacles: Array<WorldRect>,
): Array<string> {
  return elbowViolations(path, s, t, obstacles).filter(
    (problem) => !/ enters obstacle \d+$/.test(problem),
  )
}

function endOf(
  scene: Scene,
  connector: CanvasElement,
  which: 'source' | 'target',
) {
  const end = connector.connector![which]
  if (end.kind !== 'element') return { point: end.point }
  const element = scene.byId.get(end.elementId)!
  return rectEnd(
    r(element.x, element.y, element.width, element.height),
    end.attach,
  )
}

function violationsOf(scene: Scene, id: string): Array<string> {
  const connector = scene.byId.get(id)!
  return elbowViolations(
    connectorPathOf(scene, connector),
    endOf(scene, connector, 'source'),
    endOf(scene, connector, 'target'),
    mustAvoid(scene, connector),
  )
}

describe('case 1 — 工作池 to the members, past the area that holds neither end', () => {
  it('工作池 -> 會員B routes clean', () => {
    expect(violationsOf(BOARD, 'poolB')).toEqual([])
  })

  it('工作池 -> 會員C routes clean', () => {
    expect(violationsOf(BOARD, 'poolC')).toEqual([])
  })

  it('the route to 會員B stays out of the area', () => {
    const path = connectorPathOf(BOARD, BOARD.byId.get('poolB')!)!
    for (let k = 1; k < path.length; k += 1) {
      const a = path[k - 1]
      const b = path[k]
      const insideArea =
        Math.min(a.x, b.x) < AREA.x + AREA.width &&
        Math.max(a.x, b.x) > AREA.x &&
        Math.min(a.y, b.y) < AREA.y + AREA.height &&
        Math.max(a.y, b.y) > AREA.y
      expect(insideArea).toBe(false)
    }
  })
})

describe('case 2 — anchored ends that both face left', () => {
  it('計算 -> 推送蝦皮店1 runs beside both boxes and enters from the left', () => {
    expect(violationsOf(BOARD, 'calcShopee')).toEqual([])
    expect(connectorPathOf(BOARD, BOARD.byId.get('calcShopee')!)).toEqual([
      { x: 1980, y: CALC_Y },
      { x: 1826, y: CALC_Y },
      { x: 1826, y: SHOPEE_Y },
      { x: 1850, y: SHOPEE_Y },
    ])
  })

  const variants: Array<
    [string, WorldRect, WorldRect, ConnectorAttach, ConnectorAttach]
  > = [
    [
      'both RIGHT',
      r(-2380, 910, 400, 70),
      r(-2060, 1050, 210, 70),
      { x: 1, y: CALC_ATTACH.y },
      { x: 1, y: SHOPEE_ATTACH.y },
    ],
    [
      'both UP',
      r(910, 1980, 70, 400),
      r(1050, 1850, 70, 210),
      { x: CALC_ATTACH.y, y: 0 },
      { x: SHOPEE_ATTACH.y, y: 0 },
    ],
    [
      'both DOWN',
      r(910, -2380, 70, 400),
      r(1050, -2060, 70, 210),
      { x: CALC_ATTACH.y, y: 1 },
      { x: SHOPEE_ATTACH.y, y: 1 },
    ],
  ]
  for (const [name, source, target, sourceAttach, targetAttach] of variants) {
    it(`${name}: routes clean`, () => {
      const s = rectEnd(source, sourceAttach)
      const t = rectEnd(target, targetAttach)
      expect(elbowViolations(connectorPath(s, t, 'elbow'), s, t, [])).toEqual(
        [],
      )
    })
  }

  it('wraps round a target that sits right beside the source', () => {
    const s = rectEnd(r(200, 0, 100, 100), SIDE.left)
    const t = rectEnd(r(0, 0, 100, 100), SIDE.left)
    expect(elbowViolations(connectorPath(s, t, 'elbow'), s, t, [])).toEqual([])
  })
})

describe('case 3 — Coupang推送 -> 4. stays out of both boxes', () => {
  it('routes clean', () => {
    expect(violationsOf(BOARD, 'coupang4')).toEqual([])
  })

  it('takes the one-bend route from the bottom face into the right face', () => {
    expect(connectorPathOf(BOARD, BOARD.byId.get('coupang4')!)).toEqual([
      { x: 2435, y: 1120 },
      { x: 2435, y: 1210 },
      { x: 2380, y: 1210 },
    ])
  })
})

describe('the whole board and the area 「會員 A 的一輪」', () => {
  it('every connector on the board routes clean', () => {
    for (const element of BOARD.elements) {
      if (!element.connector) continue
      expect({
        id: element.id,
        problems: violationsOf(BOARD, element.id),
      }).toEqual({
        id: element.id,
        problems: [],
      })
    }
  })

  it('every pair of shapes in the area routes clean, legacy and on every side', () => {
    const inside = ['calc', 'shopee', 'coupang', 'step4']
    const sides: Array<ConnectorAnchor | null> = [
      null,
      'top',
      'right',
      'bottom',
      'left',
    ]
    let routed = 0
    for (const sourceId of inside) {
      for (const targetId of inside) {
        if (sourceId === targetId) continue
        for (const sourceSide of sides) {
          for (const targetSide of sides) {
            if ((sourceSide === null) !== (targetSide === null)) continue
            const scene = sceneFrom([
              ...SHAPES,
              conn(
                'line',
                {
                  id: sourceId,
                  ...(sourceSide ? { attach: SIDE[sourceSide] } : {}),
                },
                {
                  id: targetId,
                  ...(targetSide ? { attach: SIDE[targetSide] } : {}),
                },
                'elbow',
                20,
              ),
            ])
            const label = `${sourceId}.${sourceSide ?? 'legacy'} -> ${targetId}.${targetSide ?? 'legacy'}`
            expect({ label, problems: violationsOf(scene, 'line') }).toEqual({
              label,
              problems: [],
            })
            routed += 1
          }
        }
      }
    }
    expect(routed).toBe(12 * 17)
  })
})

describe('other layouts', () => {
  const layouts: Array<[string, EndpointGeometry, EndpointGeometry]> = [
    [
      'opposite-facing ends with a gap between them',
      rectEnd(r(200, 0, 100, 100), SIDE.right),
      rectEnd(r(0, 200, 100, 100), SIDE.left),
    ],
    [
      'opposite-facing ends level with each other',
      rectEnd(r(200, 0, 100, 100), SIDE.right),
      rectEnd(r(0, 50, 100, 100), SIDE.left),
    ],
    [
      'perpendicular ends with the target behind the source',
      rectEnd(r(200, 0, 100, 100), SIDE.right),
      rectEnd(r(0, 200, 100, 100), SIDE.top),
    ],
    [
      'perpendicular ends with the target level with the source',
      rectEnd(r(200, 0, 100, 100), SIDE.right),
      rectEnd(r(0, 60, 100, 100), SIDE.top),
    ],
  ]
  for (const [name, source, target] of layouts) {
    it(`${name}: routes clean`, () => {
      expect(
        elbowViolations(
          connectorPath(source, target, 'elbow'),
          source,
          target,
          [],
        ),
      ).toEqual([])
    })
  }

  it('goes round an obstacle between the ends', () => {
    const s = rectEnd(r(0, 0, 100, 100), SIDE.right)
    const t = rectEnd(r(400, 0, 100, 100), SIDE.left)
    const wall = r(200, -100, 100, 300)
    expect(
      elbowViolations(connectorPath(s, t, 'elbow', undefined, [wall]), s, t, [
        wall,
      ]),
    ).toEqual([])
  })

  it('reaches a free end without a face', () => {
    const s = rectEnd(r(0, 0, 100, 100), SIDE.bottom)
    const t: EndpointGeometry = { point: { x: 400, y: -200 } }
    const wall = r(150, -300, 60, 400)
    expect(
      elbowViolations(connectorPath(s, t, 'elbow', undefined, [wall]), s, t, [
        wall,
      ]),
    ).toEqual([])
  })

  it('gives the same path whatever order the obstacles come in', () => {
    const s = rectEnd(POOL)
    const t = rectEnd(MEMBER_C)
    const first = connectorPath(s, t, 'elbow', undefined, [AREA, MEMBER_B])
    const second = connectorPath(s, t, 'elbow', undefined, [MEMBER_B, AREA])
    expect(second).toEqual(first)
  })
})

describe('when no clean route exists', () => {
  it(`crosses only the wall that splits two stacked shapes (${ELBOW_SOFT_COST} per shape crossed)`, () => {
    const s = rectEnd(r(0, 0, 100, 100))
    const t = rectEnd(r(0, 400, 100, 100))
    const wall = r(-1500, 200, 3000, 40)
    // A box under the wall, on the straight line between the two ends.
    const box = r(20, 280, 60, 30)
    const obstacles = [wall, box]
    const plan = planElbow(s, t, obstacles)
    expect(plan.kind).toBe('crossing')
    expect(elbowCrossings(plan.path!, obstacles)).toEqual([0])
    expect(structuralViolations(plan.path, s, t, obstacles)).toEqual([])
    expect(connectorPath(s, t, 'elbow', undefined, obstacles)).toEqual(
      plan.path,
    )
  })

  it('crosses only the shape that covers an end', () => {
    const s = rectEnd(r(0, 0, 100, 100))
    const t = rectEnd(r(400, 0, 100, 100))
    const lid = r(350, -50, 200, 200)
    const aside = r(200, -200, 60, 120)
    const obstacles = [lid, aside]
    expect(routeElbow(s, t, obstacles)).toBeNull()
    const plan = planElbow(s, t, obstacles)
    expect(plan.kind).toBe('crossing')
    expect(elbowCrossings(plan.path!, obstacles)).toEqual([0])
    expect(structuralViolations(plan.path, s, t, obstacles)).toEqual([])
  })

  it('searches only the corridor between the ends when the region is over the grid cap', () => {
    // The target sits inside a ring whose walls block every stub.
    const s = rectEnd(r(0, 0, 100, 100))
    const t = rectEnd(r(400, 0, 100, 100))
    const ring = [
      r(360, -40, 180, 10),
      r(360, 130, 180, 10),
      r(360, -40, 10, 180),
      r(530, -40, 10, 180),
    ]
    // 400 small boxes in the widened region, all outside the corridor: the
    // ends' bounding box grown by ELBOW_REGION_MARGIN (x -120..620,
    // y -120..220). With them the widened grid is over the size cap.
    let seed = 3
    const random = () => {
      seed = (seed * 48271) % 2147483647
      return seed / 2147483647
    }
    const crowd: Array<WorldRect> = []
    while (crowd.length < 400) {
      const x = -600 + random() * 1690
      const y = random() < 0.5 ? -590 + random() * 400 : 270 + random() * 420
      crowd.push(r(x, y, 6, 6))
    }
    const obstacles = [...ring, ...crowd]
    const plan = planElbow(s, t, obstacles)
    expect(plan.kind).toBe('crossing')
    expect(elbowCrossings(plan.path!, obstacles)).toEqual([2])
    expect(structuralViolations(plan.path, s, t, obstacles)).toEqual([])
    for (const point of plan.path!) {
      expect(point.x).toBeGreaterThanOrEqual(-120)
      expect(point.x).toBeLessThanOrEqual(620)
      expect(point.y).toBeGreaterThanOrEqual(-120)
      expect(point.y).toBeLessThanOrEqual(220)
    }
  })

  it('leaves the scene free point unfrozen when it draws the plain elbow', () => {
    // A free target inside the source rect: every stub is blocked, so the
    // line is the plain elbow, which starts or ends on the free point.
    const scene = sceneFrom([
      el('box', r(0, 0, 100, 100), 0),
      el('line', r(0, 0, 1, 1), 1, {
        kind: 'connector',
        connector: {
          source: { kind: 'element', elementId: 'box' },
          target: { kind: 'point', point: { x: 50, y: 60 } },
          routing: 'elbow',
        },
      }),
    ])
    const line = scene.byId.get('line')!
    const path = connectorPathOf(scene, line)
    expect(path).not.toBeNull()
    expect(Object.isFrozen(path)).toBe(true)
    const link = line.connector!
    expect(
      link.target.kind === 'point' && Object.isFrozen(link.target.point),
    ).toBe(false)
  })

  it('falls back to the plain elbow for overlapping ends', () => {
    const s = rectEnd(r(0, 0, 100, 100), SIDE.right)
    const t = rectEnd(r(40, 40, 100, 100), SIDE.left)
    expect(() => connectorPath(s, t, 'elbow')).not.toThrow()
    expect(routeElbow(s, t, [])).toBeNull()
    expect(planElbow(s, t, [])).toMatchObject({
      kind: 'plain',
      cause: 'ends-overlap',
    })
  })
})

describe('elbowObstacles', () => {
  it('leaves out the ends, connectors and the area that holds both ends', () => {
    const connector = BOARD.byId.get('calcShopee')!
    const obstacles = elbowObstacles(
      BOARD,
      connector.connector!,
      endOf(BOARD, connector, 'source'),
      endOf(BOARD, connector, 'target'),
    ).map((o) => r(o.x, o.y, o.width, o.height))
    expect(obstacles).not.toContainEqual(AREA)
    expect(obstacles).not.toContainEqual(CALC)
    expect(obstacles).not.toContainEqual(SHOPEE)
    expect(obstacles).toContainEqual(STEP_4)
    // Every obstacle is one of the shapes; no connector placeholder rect.
    expect(obstacles).toHaveLength(5)
    expect(obstacles).not.toContainEqual(r(0, 0, 1, 1))
  })

  it('routes a long connector across a dense board without giving up', () => {
    let seed = 11
    const random = () => {
      seed = (seed * 48271) % 2147483647
      return seed / 2147483647
    }
    const s = rectEnd(r(0, 0, 100, 100))
    const t = rectEnd(r(2400, 1200, 100, 100))
    const crowd: Array<WorldRect> = []
    while (crowd.length < 160) {
      const box = r(
        200 + Math.floor(random() * 2100),
        Math.floor(random() * 1300),
        20 + Math.floor(random() * 20),
        20 + Math.floor(random() * 20),
      )
      crowd.push(box)
    }
    const route = routeElbow(s, t, crowd)
    expect(route).not.toBeNull()
    expect(elbowViolations(route, s, t, crowd)).toEqual([])
  })

  it('ends a line at a free point with a segment long enough for the arrowhead', () => {
    const s = rectEnd(r(0, 0, 100, 100), SIDE.right)
    const t: EndpointGeometry = { point: { x: 300, y: 260 } }
    // A box edge, padded, sits 3 units from the free point's column.
    const near = r(315, 100, 100, 100)
    const route = routeElbow(s, t, [near])!
    expect(elbowViolations(route, s, t, [near])).toEqual([])
  })

  it('leaves out a shape inside a rect end, so the face beside it still routes clean', () => {
    const scene = sceneFrom([
      el('area', r(0, 0, 400, 300), 0),
      el('member', r(315, 110, 80, 80), 1),
      el('blocker', r(500, 50, 60, 200), 2),
      el('target', r(700, 100, 100, 100), 3),
      conn(
        'line',
        { id: 'area', attach: SIDE.right },
        { id: 'target', attach: SIDE.left },
        'elbow',
        9,
      ),
    ])
    const line = scene.byId.get('line')!
    const obstacles = elbowObstacles(
      scene,
      line.connector!,
      endOf(scene, line, 'source'),
      endOf(scene, line, 'target'),
    ).map((o) => r(o.x, o.y, o.width, o.height))
    expect(obstacles).toEqual([r(500, 50, 60, 200)])
    expect(violationsOf(scene, 'line')).toEqual([])
  })

  it('keeps the area when it holds neither end', () => {
    const connector = BOARD.byId.get('poolB')!
    const obstacles = elbowObstacles(
      BOARD,
      connector.connector!,
      endOf(BOARD, connector, 'source'),
      endOf(BOARD, connector, 'target'),
    ).map((o) => r(o.x, o.y, o.width, o.height))
    expect(obstacles).toContainEqual(AREA)
  })

  it('leaves straight and curved connectors as connectorPath draws them', () => {
    for (const routing of ['straight', 'curved'] as const) {
      const scene = sceneFrom([
        ...SHAPES,
        conn('line', { id: 'pool' }, { id: 'memberB' }, routing, 20),
      ])
      expect(connectorPathOf(scene, scene.byId.get('line')!)).toEqual(
        connectorPath(rectEnd(POOL), rectEnd(MEMBER_B), routing),
      )
    }
  })
})
