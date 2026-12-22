// e2e/connector-elbow-routing.spec.ts
// Elbow connectors route round every shape that does not contain one of
// their ends, and leave and enter their ends square to a face.
//
// The seed (e2e/seed-elbow-routing.ts) builds three layouts from a user board
// on one board. The spec reads every connector's drawn polyline from the
// `window.__canvasEngine` test hook (`connectorPaths`, resolved with the
// renderer's own `connectorPathOf`) and checks it against every element rect.
// It then drags a loose box with the mouse into the way of 工作池 -> 會員B and
// checks that the line goes round it, before and after a reload.
//
// Element moves persist in the dev server, so the reload reads the moved box
// back from the database.
import { execFileSync } from 'node:child_process'
import { expect, test } from '@playwright/test'
import { IDS } from './fixtures'
import type { Page } from '@playwright/test'

const BOARD_URL = `/canvas/${IDS.elbowBoard}`

test.use({ viewport: { width: 1920, height: 1200 } })

test.beforeEach(() => {
  execFileSync('bun', ['run', 'e2e/seed-elbow-routing.ts'], {
    stdio: 'inherit',
  })
})

interface Point {
  x: number
  y: number
}

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

interface EngineElement extends Rect {
  id: string
  kind: string
  connector?: {
    source: { kind: string; elementId?: string }
    target: { kind: string; elementId?: string }
    routing: string
  }
}

interface EngineState {
  elements: Array<EngineElement>
  camera: { x: number; y: number; zoom: number }
  selectedIds: Array<string>
  connectorPaths: Record<string, Array<Point> | null>
}

const ELBOWS = [
  IDS.elbowPoolB,
  IDS.elbowPoolC,
  IDS.elbowCalcShopee,
  IDS.elbowCoupang4,
]

async function engine(page: Page): Promise<EngineState> {
  const state = await page.evaluate(() => window.__canvasEngine)
  if (!state) throw new Error('window.__canvasEngine is not published')
  return state
}

async function openBoard(page: Page) {
  await page.goto(BOARD_URL)
  await page.waitForSelector('canvas')
  await page.waitForFunction(
    (ids) => {
      const hook = window.__canvasEngine as
        { connectorPaths?: Record<string, unknown> } | undefined
      return ids.every((id) => hook?.connectorPaths?.[id])
    },
    ELBOWS,
    { timeout: 15_000 },
  )
}

/** Does the orthogonal segment a-b pass through the open interior of `rect`? */
function enters(a: Point, b: Point, rect: Rect): boolean {
  return (
    Math.min(a.x, b.x) < rect.x + rect.width &&
    Math.max(a.x, b.x) > rect.x &&
    Math.min(a.y, b.y) < rect.y + rect.height &&
    Math.max(a.y, b.y) > rect.y
  )
}

function contains(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  )
}

/**
 * Every rule the connector's drawn line breaks. All seeded shapes are plain
 * rectangles, so a line that leaves and enters square to a face never enters
 * either end rect at all. A shape that contains an end, or lies inside an
 * end, is not an obstacle.
 */
function violations(state: EngineState, id: string): Array<string> {
  const path = state.connectorPaths[id]
  if (!path || path.length < 2) return [`${id}: no path`]
  const connector = state.elements.find((e) => e.id === id)!
  const endIds = [
    connector.connector!.source.elementId,
    connector.connector!.target.elementId,
  ]
  const ends = state.elements.filter((e) => endIds.includes(e.id))
  const problems: Array<string> = []
  for (let k = 1; k < path.length; k += 1) {
    const a = path[k - 1]
    const b = path[k]
    if (a.x !== b.x && a.y !== b.y)
      problems.push(`${id}: segment ${k} diagonal`)
    for (const element of state.elements) {
      if (element.connector) continue
      const isEnd = endIds.includes(element.id)
      if (
        !isEnd &&
        ends.some((end) => contains(element, end) || contains(end, element))
      ) {
        continue
      }
      if (enters(a, b, element)) {
        problems.push(`${id}: segment ${k} enters ${element.id}`)
      }
    }
  }
  return problems
}

function toScreen(
  state: EngineState,
  box: { x: number; y: number },
  world: Point,
) {
  const { camera } = state
  return {
    x: box.x + (world.x - camera.x) * camera.zoom,
    y: box.y + (world.y - camera.y) * camera.zoom,
  }
}

test('elbow connectors route clean, and reroute round a box dragged into the way', async ({
  page,
}) => {
  await openBoard(page)

  // Every elbow line clears every shape that does not contain one of its ends
  // and does not lie inside one.
  let state = await engine(page)
  for (const id of ELBOWS) expect(violations(state, id)).toEqual([])

  // Zoom out round the canvas's top-left corner so the board fits on screen.
  const canvas = page.locator('canvas').first()
  const box = (await canvas.boundingBox())!
  await page.mouse.move(box.x + 5, box.y + 5)
  await page.mouse.wheel(0, 400)
  await expect
    .poll(async () => (await engine(page)).camera.zoom)
    .toBeLessThan(0.5)
  state = await engine(page)

  // The drop spot sits on the line 工作池 -> 會員B draws before the drag.
  const blocker = state.elements.find((e) => e.id === IDS.elbowBlocker)!
  const drop = { x: 2470, y: 360 }
  const dropRect = {
    x: drop.x - blocker.width / 2,
    y: drop.y - blocker.height / 2,
    width: blocker.width,
    height: blocker.height,
  }
  const before = state.connectorPaths[IDS.elbowPoolB]!
  expect(
    before.slice(1).some((point, k) => enters(before[k], point, dropRect)),
  ).toBe(true)

  // Drag the box there with the mouse.
  const grab = toScreen(state, box, {
    x: blocker.x + blocker.width / 2,
    y: blocker.y + blocker.height / 2,
  })
  const release = toScreen(state, box, drop)
  await page.mouse.move(grab.x, grab.y)
  await page.mouse.down()
  await page.mouse.move(release.x, release.y, { steps: 12 })
  await page.mouse.up()

  await expect
    .poll(async () => {
      const moved = (await engine(page)).elements.find(
        (e) => e.id === IDS.elbowBlocker,
      )!
      return (
        Math.abs(moved.x - dropRect.x) < 20 &&
        Math.abs(moved.y - dropRect.y) < 20
      )
    })
    .toBe(true)

  // After the drag: the line goes round the box, and every other line stays
  // clean too.
  state = await engine(page)
  const moved = state.elements.find((e) => e.id === IDS.elbowBlocker)!
  const after = state.connectorPaths[IDS.elbowPoolB]!
  expect(after).not.toEqual(before)
  expect(
    after.slice(1).some((point, k) => enters(after[k], point, moved)),
  ).toBe(false)
  for (const id of ELBOWS) expect(violations(state, id)).toEqual([])

  // After a reload the moved box comes back from the database and the line
  // still goes round it.
  await expect
    .poll(
      async () => {
        await openBoard(page)
        const reloaded = (await engine(page)).elements.find(
          (e) => e.id === IDS.elbowBlocker,
        )!
        return { x: reloaded.x, y: reloaded.y }
      },
      { timeout: 30_000 },
    )
    .toEqual({ x: moved.x, y: moved.y })
  state = await engine(page)
  expect(state.connectorPaths[IDS.elbowPoolB]).toEqual(after)
  for (const id of ELBOWS) expect(violations(state, id)).toEqual([])
})
