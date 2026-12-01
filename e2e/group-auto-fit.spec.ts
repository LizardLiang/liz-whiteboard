// e2e/group-auto-fit.spec.ts
// A group's frame grows to contain its members plus 24px padding.
//
// Mirrors e2e/version-history.spec.ts: shared login from global-setup, a
// dedicated board re-seeded by a Bun script before every test (Playwright's
// runner is Node and has no bun:sqlite), reads through the canvas test hook
// `window.__canvasEngine` because canvas content has no DOM.
//
// Covered:
//   (a) dragging a member past the frame's bottom edge grows the frame, and
//       the grown frame survives a reload;
//   (b) a member moved below the frame by a raw SQL write (how the MCP
//       service writes the SQLite file) is fitted when the board is opened,
//       and a second load writes nothing.
//
// The dev stack runs Socket.IO in a separate process, so the load-time
// refit's broadcast reaches no client there; the spec asserts the served and
// persisted frame instead.
import { execFileSync } from 'node:child_process'
import { expect, test } from '@playwright/test'
import { IDS } from './fixtures'
import type { Page } from '@playwright/test'

const BOARD_URL = `/canvas/${IDS.groupFitBoard}`
const PADDING = 24

test.use({ viewport: { width: 1600, height: 1000 } })

test.beforeEach(() => {
  execFileSync('bun', ['run', 'e2e/seed-group-fit.ts'], { stdio: 'inherit' })
})

interface EngineElement {
  id: string
  kind: string
  x: number
  y: number
  width: number
  height: number
  group?: { childIds: Array<string> }
}

interface EngineState {
  elements: Array<EngineElement>
  camera: { x: number; y: number; zoom: number }
}

interface StoredFrame {
  positionX: number
  positionY: number
  width: number
  height: number
  revision: number
}

async function engine(page: Page): Promise<EngineState> {
  const state = await page.evaluate(() => window.__canvasEngine)
  if (!state) throw new Error('window.__canvasEngine is not published')
  return state
}

async function openBoard(page: Page): Promise<EngineState> {
  await page.goto(BOARD_URL)
  await page.waitForSelector('canvas')
  await page.waitForFunction(() => window.__canvasEngine !== undefined, null, {
    timeout: 15_000,
  })
  return engine(page)
}

async function worldToPage(page: Page, world: { x: number; y: number }) {
  const box = await page.locator('canvas').boundingBox()
  if (!box) throw new Error('canvas has no bounding box')
  const { camera } = await engine(page)
  return {
    x: box.x + (world.x - camera.x) * camera.zoom,
    y: box.y + (world.y - camera.y) * camera.zoom,
  }
}

function byId(state: EngineState, id: string): EngineElement {
  const element = state.elements.find((candidate) => candidate.id === id)
  if (!element) throw new Error(`element ${id} is not on the board`)
  return element
}

/** The group row as stored in this worker's SQLite file. */
function storedGroup(): StoredFrame {
  const out = execFileSync('bun', ['run', 'e2e/seed-group-fit.ts', 'read'], {
    encoding: 'utf8',
  })
  const line = out.trim().split('\n').pop()!
  return JSON.parse(line) as StoredFrame
}

/** The frame holds every member box with at least the padding around it. */
function expectFitted(state: EngineState) {
  const group = byId(state, IDS.groupFitGroup)
  for (const id of group.group!.childIds) {
    const member = byId(state, id)
    expect(member.x - group.x).toBeGreaterThanOrEqual(PADDING - 0.5)
    expect(member.y - group.y).toBeGreaterThanOrEqual(PADDING - 0.5)
    expect(
      group.x + group.width - (member.x + member.width),
    ).toBeGreaterThanOrEqual(PADDING - 0.5)
    expect(
      group.y + group.height - (member.y + member.height),
    ).toBeGreaterThanOrEqual(PADDING - 0.5)
  }
  return group
}

test('dragging a member past the bottom edge grows the frame, and it persists', async ({
  page,
}) => {
  const before = await openBoard(page)
  const frameBefore = byId(before, IDS.groupFitGroup)
  const rectB = byId(before, IDS.groupFitRectB)
  expect(frameBefore.y + frameBefore.height).toBe(424)

  // Rectangle B's centre is (625, 350). Moving it 50 down keeps the centre
  // inside the frame (so it stays a member) and puts its bottom edge at 450,
  // past the frame's bottom at 424.
  const from = await worldToPage(page, { x: 625, y: 350 })
  const to = await worldToPage(page, { x: 625, y: 400 })
  // Click 1 selects the whole group; the second press of the same
  // multi-click targets the member itself, so the drag moves only B.
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.up()
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 10 })
  await page.mouse.move(to.x, to.y)
  await page.mouse.up()

  await expect
    .poll(async () => byId(await engine(page), IDS.groupFitRectB).y)
    .toBeGreaterThan(rectB.y + 20)
  const after = await engine(page)
  const movedB = byId(after, IDS.groupFitRectB)
  const grown = expectFitted(after)
  expect(grown.group!.childIds).toContain(IDS.groupFitRectB)
  expect(grown.y + grown.height).toBeCloseTo(
    movedB.y + movedB.height + PADDING,
    0,
  )
  // Grow only: the top and sides stay where they were.
  expect(grown.x).toBeCloseTo(frameBefore.x, 0)
  expect(grown.y).toBeCloseTo(frameBefore.y, 0)
  expect(grown.width).toBeCloseTo(frameBefore.width, 0)

  // Persisted: the server has the grown frame.
  await expect.poll(() => storedGroup().height).toBeCloseTo(grown.height, 0)

  await page.reload()
  await page.waitForSelector('canvas')
  await page.waitForFunction(() => window.__canvasEngine !== undefined, null, {
    timeout: 15_000,
  })
  const reloaded = byId(await engine(page), IDS.groupFitGroup)
  expect(reloaded.y + reloaded.height).toBeCloseTo(grown.y + grown.height, 0)
  expect(byId(await engine(page), IDS.groupFitRectB).y).toBeCloseTo(movedB.y, 0)
})

test('a member written below the frame straight into SQLite is fitted on open, once', async ({
  page,
}) => {
  const seeded = storedGroup()
  execFileSync('bun', ['run', 'e2e/seed-group-fit.ts', 'mcp'], {
    stdio: 'inherit',
  })

  const opened = await openBoard(page)
  const rectB = byId(opened, IDS.groupFitRectB)
  expect(rectB.y).toBe(700)
  const group = expectFitted(opened)
  expect(group.y + group.height).toBe(700 + 100 + PADDING)
  expect(group.x).toBe(seeded.positionX)
  expect(group.y).toBe(seeded.positionY)

  const firstLoad = storedGroup()
  expect(firstLoad.height).toBe(group.height)
  expect(firstLoad.revision).toBe(seeded.revision + 1)

  await page.reload()
  await page.waitForSelector('canvas')
  await page.waitForFunction(() => window.__canvasEngine !== undefined, null, {
    timeout: 15_000,
  })
  expectFitted(await engine(page))
  // The board already fits: the second load writes nothing.
  expect(storedGroup().revision).toBe(firstLoad.revision)
})
