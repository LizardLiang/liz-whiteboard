// e2e/canvas-affordances.spec.ts
// End-to-end coverage for canvas table affordances (note / comment /
// relations) — see .claude/.Arena/tactical-plans/canvas-table-affordances.md.
// Canvas is now the default render path (canvas-node-rendering-migration
// Phase 5), which strips tables to chrome-light DOM (header/columns painted
// on <canvas>, no in-node buttons — CanvasNodeLayer paints OVER them, so
// in-node DOM buttons would be invisible). This spec restores the note/
// comment affordances via the chosen model: canvas-drawn indicator glyphs
// (visibility, NOT e2e-testable — pixels, see the tactical plan's Validation
// section for the required visual check) + a right-click context menu
// (action, fully e2e-testable — this file).
//
// Reuses the same stress-seed harness as canvas-edit-overlay.spec.ts (own
// beforeAll re-seed — the suite runs with workers:1/fullyParallel:false, so
// re-seeding the shared stress whiteboard per spec file is safe/sequential,
// not a race). Every stress table is seeded with a note (`Stress fixture
// table N` — see e2e/seed-stress.ts's insertTable call), so the Note menu
// item's popover has real content to assert without an extra setup step.
//
// Real-time broadcast is NOT asserted here: Socket.IO's `io` is null in the
// dev Vite process, so comment:created no-ops for peers in dev (same
// limitation noted in e2e/canvas-comments.spec.ts). Persistence is verified
// via reload, not the live broadcast.
//
// Validates (tactical plan Validation section, (a)-(d)):
//  (a) right-click a chrome-light table → the menu shows Note (editor) +
//      Comment
//  (b) choosing Comment opens the comment popover WITHOUT the full
//      `.table-header` mounting (stays 0 — proves no edit-mode entry)
//  (c) a comment persists after close + reload
//  (d) a viewer sees Comment but not Note in the menu; opening Note is not
//      offered at all (no edit-mode entry point for it either)
import { execFileSync } from 'node:child_process'
import { expect, test } from '@playwright/test'
import { getViewportScale, tableNode } from './canvas-helpers'
import { IDS } from './fixtures'
import { openViewerPage } from './viewer-session'
import type { Browser, Locator, Page } from '@playwright/test'

const STRESS_TABLE_COUNT = 12

const WB_URL = `/whiteboard/${IDS.stressWhiteboard}?canvas=1`

test.use({ viewport: { width: 1600, height: 1000 } })

test.beforeAll(() => {
  execFileSync('bun', ['run', 'e2e/seed-stress.ts'], {
    stdio: 'inherit',
    env: { ...process.env, STRESS_TABLE_COUNT: String(STRESS_TABLE_COUNT) },
  })
})

async function openStressWhiteboardCanvasMode(page: Page) {
  await page.goto(WB_URL)
  await expect(
    page.getByRole('heading', { name: `E2E Stress (${STRESS_TABLE_COUNT})` }),
  ).toBeVisible()
  await expect(page.getByTestId('canvas-node-layer')).toBeVisible()
}

/** Chrome-light table nodes (canvas mode, not currently overlaid) — same
 * helper as canvas-edit-overlay.spec.ts. */
function chromeLightNodes(page: Page): Locator {
  return page.locator('[data-testid="table-node-chrome-light"]')
}

/** Right-click a chrome-light node via a direct `dispatchEvent`, not a
 * coordinate-based Playwright `.click({ button: 'right' })`. Same rationale
 * as canvas-edit-overlay.spec.ts's `dblclickRow`/`dblclickTable` helpers:
 * React Flow's edge layer renders ABOVE nodes with a wide invisible hit-path
 * per edge, which on this densely connected stress board can be the actual
 * topmost element at a node's on-screen center — dispatching the event
 * directly on the node element sidesteps hit-testing entirely. */
async function rightClickTable(node: Locator) {
  await node.dispatchEvent('contextmenu', { bubbles: true, cancelable: true })
}

function noteMenuItem(page: Page): Locator {
  return page.getByRole('menuitem', { name: 'Note', exact: true })
}

function commentMenuItem(page: Page): Locator {
  return page.getByRole('menuitem', { name: 'Comment', exact: true })
}

test.describe('Canvas table affordances — context menu (tactical plan: canvas-table-affordances)', () => {
  test('right-click shows Note + Comment for an editor; opening Note shows the seeded note WITHOUT mounting the edit overlay', async ({
    page,
  }) => {
    await openStressWhiteboardCanvasMode(page)

    const targetNode = chromeLightNodes(page).nth(4)
    await rightClickTable(targetNode)

    // (a) — both items present for an editor (the seeded e2e user is the
    // project ADMIN — see e2e/seed-stress.ts).
    await expect(noteMenuItem(page)).toBeVisible()
    await expect(commentMenuItem(page)).toBeVisible()

    await noteMenuItem(page).click()

    // A seeded note (`Stress fixture table N` — every stress table gets one,
    // see e2e/seed-stress.ts's insertTable call) is pre-filled — proves the
    // SAME TableNotePopover/handleTableNoteSave the full-DOM header uses is
    // reused, not a stub. Asserted by pattern, not a specific N: React
    // Flow's internal nodeLookup Map iteration order (which CanvasNodeLayer
    // and the chrome-light DOM both render from) is not guaranteed to match
    // seed insertion order 1:1, so `nth(4)` above is not guaranteed to be
    // literally "table 4".
    const textarea = page.getByRole('textbox')
    await expect(textarea).toBeVisible()
    await expect(textarea).toHaveValue(/^Stress fixture table \d+$/)

    // (b)/(d) — opening it did NOT enter edit mode: the table stays
    // canvas-drawn (no full-DOM `.table-header` mounted), unlike
    // double-clicking the table (canvas-edit-overlay.spec.ts), which does.
    await expect(page.locator('.table-header')).toHaveCount(0)
    await expect(chromeLightNodes(page)).toHaveCount(STRESS_TABLE_COUNT)

    await page.keyboard.press('Escape')
  })

  test('choosing Comment opens the popover without mounting the edit overlay, and a new comment persists after close + reload', async ({
    page,
  }) => {
    await openStressWhiteboardCanvasMode(page)

    const targetNode = chromeLightNodes(page).nth(5)
    await rightClickTable(targetNode)
    await commentMenuItem(page).click()

    // (b) — the comment popover opened (no seeded comments on this table
    // yet) WITHOUT the full-DOM edit overlay mounting.
    await expect(page.getByText('No comments yet.')).toBeVisible()
    await expect(page.locator('.table-header')).toHaveCount(0)
    await expect(chromeLightNodes(page)).toHaveCount(STRESS_TABLE_COUNT)

    // Create a comment through the SAME composer/handler the full-DOM
    // header's badge popover uses (onCreateTableComment).
    const body = 'Canvas-affordances e2e comment on stress_table_5.'
    await page.getByPlaceholder('Start a new thread...').fill(body)
    await page.getByRole('button', { name: 'Comment', exact: true }).click()
    await expect(page.getByText(body)).toBeVisible()

    await page.keyboard.press('Escape')

    // (c) — persists across reload (dev Socket.IO broadcast no-ops — see
    // file header note; persistence is checked via a fresh load).
    await page.reload()
    await expect(page.getByTestId('canvas-node-layer')).toBeVisible()

    const reloadedNode = chromeLightNodes(page).nth(5)
    await rightClickTable(reloadedNode)
    await commentMenuItem(page).click()
    await expect(page.getByText(body)).toBeVisible()
    await expect(page.locator('.table-header')).toHaveCount(0)
    await page.keyboard.press('Escape')
  })
})

/**
 * Log in as the seeded VIEWER-role project member (e2e/seed-stress.ts) via
 * the real /login form, mirroring global-setup.ts's login flow but scoped
 * to this one test (not the shared STORAGE_STATE, which is the ADMIN e2e
 * user). Deliberately NOT the public `/share/:token` path — that renders
 * with `viewerRole={null}` (share.$token.tsx), which gates BOTH `canEdit`
 * AND `canComment` to false and so cannot discriminate the "Comment is
 * viewer+, Note is editor+" permission split this test exists to prove. A
 * real authenticated `ProjectMember` with role `VIEWER` is the only way to
 * get `canComment=true` together with `canEdit=false`
 * (`hasMinimumRole` in src/lib/auth/permissions.ts).
 */
async function loginAsViewer(browser: Browser): Promise<Page> {
  // No form login here: global-setup.ts logs the viewer in once per stack and
  // saves the session. A form login per test spent the login IP limiter (30
  // per 15 min, one shared bucket per server process). See viewer-session.ts.
  return openViewerPage(browser)
}

test.describe('Canvas table affordances — viewer permission gate', () => {
  test('a VIEWER-role project member sees Comment but not Note in the context menu', async ({
    browser,
  }) => {
    const viewerPage = await loginAsViewer(browser)

    // Dedicated project/whiteboard (IDS.viewerProject/viewerWhiteboard, seeded
    // by e2e/seed-stress.ts) — NOT the shared stress board, which this VIEWER
    // user is not a member of (see IDS.viewerProject's fixtures.ts comment for
    // why a shared-project membership was reverted: it broke an unrelated
    // spec's Share panel layout).
    await viewerPage.goto(`/whiteboard/${IDS.viewerWhiteboard}?canvas=1`)
    await expect(
      viewerPage.getByRole('heading', { name: 'E2E Viewer Whiteboard' }),
    ).toBeVisible()
    await expect(viewerPage.getByTestId('canvas-node-layer')).toBeVisible()

    const node = chromeLightNodes(viewerPage).nth(0)
    await expect(node).toBeVisible()
    await rightClickTable(node)

    // (d) — Comment (viewer+, canComment=true for this VIEWER member) is
    // offered; Note (editor-only, canEdit=false for VIEWER) is not — same
    // gate the full-DOM header's TableNotePopover/CommentThreadPopover use.
    await expect(commentMenuItem(viewerPage)).toBeVisible()
    await expect(noteMenuItem(viewerPage)).toHaveCount(0)

    await viewerPage.keyboard.press('Escape')
    await viewerPage.context().close()
  })
})

// ---------------------------------------------------------------------------
// Related-tables panel — open / close paths + glyph tooltip.
//
// The panel and the header glyphs are painted on <canvas>, so each test finds
// them by probing the pane: the glyph by the tooltip it raises on hover, the ×
// by the pointer cursor the layer sets over a hitbox (the panel header row
// holds no other hitbox). Uses the base two-table board (users -> orders, see
// e2e/seed.ts); the sr-only `table-relations-panel` mirror reports open/closed.
//
// Replay regression (an old request replayed after the table remounted):
// remounts only happen when viewport culling unmounts off-screen tables, which
// needs a board over VIEWPORT_CULLING_NODE_THRESHOLD (150). The exact-once
// guarantee is asserted in TableNode.test.tsx; the pan-away-and-back test here
// covers the user-visible half on the small board.
// ---------------------------------------------------------------------------
const RELATIONS_WB_URL = `/whiteboard/${IDS.whiteboard}`
const HEADER_CENTER_Y = 17
const RELATIONS_TIP = 'Related tables (R)'

function relationsPanel(page: Page): Locator {
  return page.getByTestId('table-relations-panel')
}

function relationsTooltip(page: Page): Locator {
  return page.getByTestId('relations-glyph-tooltip')
}

async function openRelationsBoard(page: Page) {
  await page.goto(RELATIONS_WB_URL)
  await expect(page.getByRole('heading', { name: 'E2E ERD' })).toBeVisible()
  await expect(tableNode(page, 'users').first()).toBeVisible()
  await expect(page.getByTestId('canvas-node-layer')).toBeVisible()
}

/** Sweep the users header from its right edge inward until the relations
 * glyph tooltip shows; returns the screen point of the glyph. */
async function findRelationsGlyph(
  page: Page,
): Promise<{ x: number; y: number }> {
  const node = tableNode(page, 'users').first()
  const box = await node.boundingBox()
  if (!box) throw new Error('users node has no bounding box')
  const zoom = await getViewportScale(page)
  const y = box.y + HEADER_CENTER_Y * zoom
  for (let dx = 12; dx < 90; dx += 4) {
    const x = box.x + box.width - dx * zoom
    await page.mouse.move(x, y)
    if (await relationsTooltip(page).isVisible()) return { x, y }
  }
  throw new Error('relations glyph not found in the users header')
}

async function openRelationsViaGlyph(page: Page) {
  const { x, y } = await findRelationsGlyph(page)
  await page.mouse.click(x, y)
  await expect(relationsPanel(page)).toBeVisible()
}

/** Click the painted × in the panel header (found by cursor probing). */
async function clickPanelClose(page: Page) {
  const box = await tableNode(page, 'users').first().boundingBox()
  if (!box) throw new Error('users node has no bounding box')
  const zoom = await getViewportScale(page)
  const y = box.y + 10 * zoom
  const layer = page.getByTestId('canvas-node-layer')
  const hits: Array<number> = []
  for (
    let x = box.x + box.width + 12 * zoom;
    x < box.x + box.width + 700;
    x += 3
  ) {
    await page.mouse.move(x, y)
    const cursor = await layer.evaluate(
      (el) => el.parentElement?.style.cursor ?? '',
    )
    if (cursor === 'pointer') hits.push(x)
  }
  if (hits.length === 0) throw new Error('panel close button not found')
  await page.mouse.click(hits[Math.floor(hits.length / 2)], y)
}

test.describe('Related-tables panel — open and close paths', () => {
  test('hovering the header glyph shows the tooltip with the R hint', async ({
    page,
  }) => {
    await openRelationsBoard(page)
    await findRelationsGlyph(page)
    await expect(relationsTooltip(page)).toHaveText(RELATIONS_TIP)
    await page.mouse.move(5, 5)
    await expect(relationsTooltip(page)).toHaveCount(0)
  })

  test('glyph click opens the panel; Escape closes it', async ({ page }) => {
    await openRelationsBoard(page)
    await openRelationsViaGlyph(page)
    await expect(relationsPanel(page)).toContainText('orders')
    await page.keyboard.press('Escape')
    await expect(relationsPanel(page)).toHaveCount(0)
  })

  test('the × button in the panel header closes it', async ({ page }) => {
    await openRelationsBoard(page)
    await openRelationsViaGlyph(page)
    await clickPanelClose(page)
    await expect(relationsPanel(page)).toHaveCount(0)
  })

  test('selecting a different table closes the panel', async ({ page }) => {
    await openRelationsBoard(page)
    await openRelationsViaGlyph(page)
    const box = await tableNode(page, 'orders').first().boundingBox()
    if (!box) throw new Error('orders node has no bounding box')
    const zoom = await getViewportScale(page)
    await page.mouse.click(box.x + 24 * zoom, box.y + HEADER_CENTER_Y * zoom)
    await expect(relationsPanel(page)).toHaveCount(0)
  })

  test('a pane click closes the panel', async ({ page }) => {
    await openRelationsBoard(page)
    await openRelationsViaGlyph(page)
    const pane = await page.locator('.react-flow__pane').boundingBox()
    if (!pane) throw new Error('pane has no bounding box')
    await page.mouse.click(pane.x + 40, pane.y + pane.height - 80)
    await expect(relationsPanel(page)).toHaveCount(0)
  })

  test('a closed panel stays closed after panning away and back', async ({
    page,
  }) => {
    await openRelationsBoard(page)
    await openRelationsViaGlyph(page)
    await page.keyboard.press('Escape')
    await expect(relationsPanel(page)).toHaveCount(0)

    const pane = await page.locator('.react-flow__pane').boundingBox()
    if (!pane) throw new Error('pane has no bounding box')
    const startX = pane.x + 40
    const startY = pane.y + pane.height - 80
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(startX + 900, startY - 300, { steps: 10 })
    await page.mouse.up()
    await page.mouse.move(startX + 900, startY - 300)
    await page.mouse.down()
    await page.mouse.move(startX, startY, { steps: 10 })
    await page.mouse.up()

    await expect(tableNode(page, 'users').first()).toBeVisible()
    await expect(relationsPanel(page)).toHaveCount(0)
  })
})
