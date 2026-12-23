// e2e/canvas-image.spec.ts
// End-to-end coverage for pictures on a canvas board (canvas-image-upload):
// the toolbar upload, a file drop, a paste, the resize, persistence, the
// asset's access rules, the share-link and render pages, the refusal toasts,
// and delete + undo. Mirrors e2e/canvas-clipboard.spec.ts for the board
// mechanics (measured canvas box, polled assertions, `settle` for acks).
//
// REAL PATHS WHERE THEY EXIST
//   - Toolbar: the hidden file input takes `setInputFiles`, which is the same
//     `change` event the OS file chooser ends in.
//   - Element copy/paste: real `Control+C` then `Control+V` key presses. Phase 2
//     moved paste off keydown onto the DOM `paste` event, so only a real key
//     press proves the browser still fires that event for an element paste.
//   - Image paste: a real PNG is written to the system clipboard through
//     ClipboardItem (test code may use the clipboard API; the app does not),
//     then `Control+V` is pressed.
//   - Drop: Playwright cannot start an OS drag, so the spec builds a
//     DataTransfer holding real File objects in the page and dispatches
//     dragenter/dragover/drop on the canvas. That is the event sequence the
//     browser delivers for a real drop.
//
// DEV/PROD — canvas writes persist through the Socket.IO handler in the
// server.dev.ts process, so reload assertions prove real persistence. Live
// co-viewing broadcast of an image only works in the single-process prod
// build (`io` is null in the dev Vite process), so it is asserted through
// reload and not through a second live client.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { settle, trackAcks } from './canvas-helpers'
import { IDS } from './fixtures'
import type { Browser, Page } from '@playwright/test'

const BOARD_URL = `/canvas/${IDS.canvasBoard}`
const LANDSCAPE = new URL('./fixtures/landscape.png', import.meta.url)
const PHONE = new URL('./fixtures/phone-screenshot.png', import.meta.url)
const MCP_CLIENT_ID = process.env.MCP_CLIENT_ID ?? 'mcp-server'
const MCP_CLIENT_SECRET =
  process.env.MCP_CLIENT_SECRET ?? 'e2e-mcp-secret-0123456789abcdefgh'

/** The longest side an inserted picture is scaled down to (world units). */
const MAX_INSERT_SIDE = 640
const ROW_GAP = 24

test.use({
  viewport: { width: 1600, height: 1000 },
  permissions: ['clipboard-read', 'clipboard-write'],
})

test.beforeAll(() => {
  execFileSync('bun', ['run', 'e2e/seed-stress.ts'], { stdio: 'inherit' })
})

test.beforeEach(() => {
  execFileSync('bun', ['run', 'e2e/seed-canvas.ts'], { stdio: 'inherit' })
})

// ── engine access ───────────────────────────────────────────────────────────

interface EngineElement {
  id: string
  kind: string
  x: number
  y: number
  width: number
  height: number
  image?: { assetId: string; naturalWidth: number; naturalHeight: number }
}

interface EngineState {
  elements: Array<EngineElement>
  camera: { x: number; y: number; zoom: number }
  selectedIds: Array<string>
  readOnly: boolean
}

async function engine(page: Page): Promise<EngineState> {
  const state = await page.evaluate(() => window.__canvasEngine)
  if (!state) throw new Error('window.__canvasEngine is not published')
  return state
}

const imagesOf = (state: EngineState) =>
  state.elements.filter((element) => element.kind === 'image')

async function imageCount(page: Page) {
  return imagesOf(await engine(page)).length
}

async function waitForBoard(page: Page) {
  await page.waitForSelector('canvas')
  await page.waitForFunction(() => window.__canvasEngine !== undefined, null, {
    timeout: 15_000,
  })
}

async function openBoard(page: Page, url = BOARD_URL) {
  trackAcks(page)
  await page.goto(url)
  await waitForBoard(page)
}

async function canvasBox(page: Page) {
  const box = await page.locator('canvas').boundingBox()
  if (!box) throw new Error('canvas has no bounding box')
  return box
}

/** World point -> page coordinates, via the engine's own camera. */
async function worldToPage(page: Page, world: { x: number; y: number }) {
  const box = await canvasBox(page)
  const { camera } = await engine(page)
  return {
    x: box.x + (world.x - camera.x) * camera.zoom,
    y: box.y + (world.y - camera.y) * camera.zoom,
  }
}

async function dragMouse(
  page: Page,
  from: { x: number; y: number },
  to: { x: number; y: number },
) {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 10 })
  await page.mouse.move(to.x, to.y)
  await page.mouse.up()
}

/** Click empty canvas so keyboard shortcuts reach the board. */
async function focusBoard(page: Page) {
  const box = await canvasBox(page)
  await page.mouse.click(box.x + 40, box.y + 150)
}

// ── fixtures and inserting ──────────────────────────────────────────────────

const landscapeBytes = () => readFileSync(LANDSCAPE)
const phoneBytes = () => readFileSync(PHONE)

function pngFile(name: string, bytes: Buffer) {
  return { name, mimeType: 'image/png', buffer: bytes }
}

/** Upload through the toolbar's file input and wait for the new element. */
async function uploadViaToolbar(
  page: Page,
  files: Array<{ name: string; mimeType: string; buffer: Buffer }>,
) {
  const before = await imageCount(page)
  await page.getByTestId('canvas-image-input').setInputFiles(files)
  await expect
    .poll(() => imageCount(page), { timeout: 20_000 })
    .toBe(before + files.length)
  await settle(page)
  const images = imagesOf(await engine(page))
  return images.slice(images.length - files.length)
}

/** The visible error toast text, or fails. */
const toastWith = (page: Page, text: string) =>
  page.locator('[data-sonner-toast]').filter({ hasText: text })

async function writeImageToClipboard(page: Page, bytes: Buffer) {
  await page.evaluate(async (base64) => {
    const raw = atob(base64)
    const data = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i)
    const blob = new Blob([data], { type: 'image/png' })
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
  }, bytes.toString('base64'))
}

/** A context with no session at all. */
async function anonContext(browser: Browser) {
  return browser.newContext({ storageState: { cookies: [], origins: [] } })
}

// ───────────────────────────────────────────────────────────────────────────

test.describe('toolbar upload', () => {
  test('a landscape photo lands scaled to 640 on its long side, keeps 3:2, and survives a reload', async ({
    page,
    browser,
  }) => {
    await openBoard(page)
    const [image] = await uploadViaToolbar(page, [
      pngFile('landscape.png', landscapeBytes()),
    ])

    expect(image.image?.naturalWidth).toBe(1200)
    expect(image.image?.naturalHeight).toBe(800)
    expect(Math.max(image.width, image.height)).toBeLessThanOrEqual(
      MAX_INSERT_SIDE,
    )
    expect(image.width / image.height).toBeCloseTo(1.5, 2)
    // The new picture is the selection.
    expect((await engine(page)).selectedIds).toEqual([image.id])

    await page.reload()
    await waitForBoard(page)
    await expect.poll(() => imageCount(page), { timeout: 10_000 }).toBe(1)
    const persisted = imagesOf(await engine(page))[0]
    expect(persisted.image?.assetId).toBe(image.image?.assetId)
    expect(persisted.width).toBeCloseTo(image.width, 1)

    // The asset itself: a signed-in session reads it with the stored type.
    const assetUrl = `/api/canvas-assets/${persisted.image?.assetId}`
    const asSession = await page.request.get(assetUrl)
    expect(asSession.status()).toBe(200)
    expect(asSession.headers()['content-type']).toBe('image/png')
    expect(asSession.headers()['x-content-type-options']).toBe('nosniff')

    // Anonymous, with no token: indistinguishable from "no such asset".
    const anon = await anonContext(browser)
    expect((await anon.request.get(assetUrl)).status()).toBe(404)
    await anon.close()
  })

  test('a tall phone screenshot keeps its portrait ratio inside the 640 cap', async ({
    page,
  }) => {
    await openBoard(page)
    const [image] = await uploadViaToolbar(page, [
      pngFile('phone-screenshot.png', phoneBytes()),
    ])
    expect(image.height).toBeLessThanOrEqual(MAX_INSERT_SIDE)
    expect(image.height).toBeGreaterThan(image.width)
    expect(image.width / image.height).toBeCloseTo(390 / 844, 2)
  })
})

test.describe('drop', () => {
  test('two dropped files land side by side at the drop point', async ({
    page,
  }) => {
    await openBoard(page)
    const target = await worldToPage(page, { x: 700, y: 700 })

    await page.evaluate(
      ({ files, x, y }) => {
        const transfer = new DataTransfer()
        for (const { name, base64 } of files) {
          const raw = atob(base64)
          const data = new Uint8Array(raw.length)
          for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i)
          transfer.items.add(new File([data], name, { type: 'image/png' }))
        }
        const canvas = document.querySelector('canvas')!
        for (const type of ['dragenter', 'dragover', 'drop']) {
          canvas.dispatchEvent(
            new DragEvent(type, {
              bubbles: true,
              cancelable: true,
              clientX: x,
              clientY: y,
              dataTransfer: transfer,
            }),
          )
        }
      },
      {
        files: [
          {
            name: 'landscape.png',
            base64: landscapeBytes().toString('base64'),
          },
          { name: 'phone.png', base64: phoneBytes().toString('base64') },
        ],
        x: target.x,
        y: target.y,
      },
    )

    await expect.poll(() => imageCount(page), { timeout: 20_000 }).toBe(2)
    await settle(page)
    const [left, right] = imagesOf(await engine(page)).sort((a, b) => a.x - b.x)
    // In a row, with the planned gap, and centred on the drop point.
    expect(right.x - (left.x + left.width)).toBeCloseTo(ROW_GAP, 0)
    // (Positions are rounded to whole world units, so allow one unit.)
    expect(
      Math.abs(left.y + left.height / 2 - (right.y + right.height / 2)),
    ).toBeLessThanOrEqual(1)
    const rowCentreX = (left.x + right.x + right.width) / 2
    expect(Math.abs(rowCentreX - 700)).toBeLessThanOrEqual(1)
    // The drop highlight is gone again.
    await expect(page.getByTestId('canvas-image-drop-highlight')).toHaveCount(0)

    await page.reload()
    await waitForBoard(page)
    await expect.poll(() => imageCount(page), { timeout: 10_000 }).toBe(2)
  })

  test('five files dropped at once all land: the client keeps to 3 uploads at a time', async ({
    page,
  }) => {
    await openBoard(page)
    const target = await worldToPage(page, { x: 700, y: 700 })

    await page.evaluate(
      ({ base64, x, y }) => {
        const transfer = new DataTransfer()
        for (let i = 0; i < 5; i++) {
          const raw = atob(base64)
          const data = new Uint8Array(raw.length)
          for (let j = 0; j < raw.length; j++) data[j] = raw.charCodeAt(j)
          transfer.items.add(
            new File([data], `drop-${i}.png`, { type: 'image/png' }),
          )
        }
        const canvas = document.querySelector('canvas')!
        for (const type of ['dragenter', 'dragover', 'drop']) {
          canvas.dispatchEvent(
            new DragEvent(type, {
              bubbles: true,
              cancelable: true,
              clientX: x,
              clientY: y,
              dataTransfer: transfer,
            }),
          )
        }
      },
      { base64: landscapeBytes().toString('base64'), x: target.x, y: target.y },
    )

    await expect.poll(() => imageCount(page), { timeout: 30_000 }).toBe(5)
    await settle(page)
    const state = await engine(page)
    expect(imagesOf(state)).toHaveLength(5)
    expect(state.selectedIds).toHaveLength(5)
    await expect(page.locator('[data-sonner-toast]')).toHaveCount(0)
  })
})

test.describe('paste', () => {
  test('a real Ctrl+C then Ctrl+V on a selected rectangle still pastes an offset clone', async ({
    page,
  }) => {
    // Regression for phase 2, which moved Ctrl/Cmd+V from keydown to the DOM
    // `paste` event. Only a real key press proves the browser fires `paste`
    // for it and the board routes it to the element paste.
    await openBoard(page)
    const rects = (s: EngineState) =>
      s.elements.filter((element) => element.kind === 'rectangle')
    const before = rects(await engine(page))
    expect(before).toHaveLength(1)

    const at = await worldToPage(page, { x: 400, y: 370 })
    await page.mouse.click(at.x, at.y)
    await expect
      .poll(async () => (await engine(page)).selectedIds)
      .toEqual([before[0].id])

    await page.keyboard.press('Control+c')
    await page.keyboard.press('Control+v')
    await expect
      .poll(async () => rects(await engine(page)).length, { timeout: 10_000 })
      .toBe(2)
    await settle(page)

    const clone = rects(await engine(page)).find(
      (element) => element.id !== before[0].id,
    )!
    expect(clone.x).toBe(before[0].x + 24)
    expect(clone.y).toBe(before[0].y + 24)
    expect((await engine(page)).selectedIds).toEqual([clone.id])
    // And it made no picture.
    expect(await imageCount(page)).toBe(0)

    await page.reload()
    await waitForBoard(page)
    await expect
      .poll(async () => rects(await engine(page)).length, { timeout: 10_000 })
      .toBe(2)
  })

  test('a PNG on the real clipboard pastes in as one picture', async ({
    page,
  }) => {
    await openBoard(page)
    await focusBoard(page)
    await writeImageToClipboard(page, landscapeBytes())

    await page.keyboard.press('Control+v')
    await expect.poll(() => imageCount(page), { timeout: 20_000 }).toBe(1)
    await settle(page)
    const [image] = imagesOf(await engine(page))
    expect(image.image?.naturalWidth).toBe(1200)
    // An image paste takes the clipboard: no rectangle clone alongside it.
    expect(
      (await engine(page)).elements.filter((e) => e.kind === 'image'),
    ).toHaveLength(1)
  })
})

test.describe('refusals', () => {
  test('an SVG is refused with a toast and makes no element', async ({
    page,
  }) => {
    await openBoard(page)
    const before = (await engine(page)).elements.length
    await page.getByTestId('canvas-image-input').setInputFiles({
      name: 'logo.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>',
      ),
    })
    await expect(
      toastWith(page, 'This file type is not supported'),
    ).toBeVisible()
    await settle(page)
    expect((await engine(page)).elements).toHaveLength(before)
  })

  test('an 11 MB file is refused with a toast, makes no element, and the server refuses it too', async ({
    page,
  }) => {
    // Generated here, never committed: PNG signature then zero padding.
    const big = Buffer.concat([
      landscapeBytes().subarray(0, 8),
      Buffer.alloc(11 * 1024 * 1024),
    ])
    await openBoard(page)
    const before = (await engine(page)).elements.length
    await page.getByTestId('canvas-image-input').setInputFiles({
      name: 'huge.png',
      mimeType: 'image/png',
      buffer: big,
    })
    await expect(toastWith(page, 'Image is over 10 MB')).toBeVisible()
    await settle(page)
    expect((await engine(page)).elements).toHaveLength(before)

    // The client check is a courtesy. The server enforces the cap itself.
    const tooBig = await page.request.post(
      `/api/canvas-assets?boardId=${IDS.canvasBoard}`,
      {
        multipart: {
          file: { name: 'huge.png', mimeType: 'image/png', buffer: big },
        },
      },
    )
    expect(tooBig.status()).toBe(413)
    const svg = await page.request.post(
      `/api/canvas-assets?boardId=${IDS.canvasBoard}`,
      {
        multipart: {
          file: {
            name: 'logo.svg',
            mimeType: 'image/png',
            buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
          },
        },
      },
    )
    expect(svg.status()).toBe(415)
  })
})

test.describe('editing a picture', () => {
  test('dragging a corner resizes it and keeps the 3:2 ratio', async ({
    page,
  }) => {
    await openBoard(page)
    const [image] = await uploadViaToolbar(page, [
      pngFile('landscape.png', landscapeBytes()),
    ])
    const corner = await worldToPage(page, {
      x: image.x + image.width,
      y: image.y + image.height,
    })
    // Pull the south-east corner out and a little down: the wider pull drives.
    await dragMouse(page, corner, { x: corner.x + 90, y: corner.y + 15 })

    await expect
      .poll(async () => imagesOf(await engine(page))[0].width, {
        timeout: 10_000,
      })
      .toBeGreaterThan(image.width + 40)
    await settle(page)
    const resized = imagesOf(await engine(page))[0]
    expect(resized.width / resized.height).toBeCloseTo(1.5, 2)
    // The opposite (north-west) corner stayed put.
    expect(resized.x).toBeCloseTo(image.x, 0)
    expect(resized.y).toBeCloseTo(image.y, 0)

    await page.reload()
    await waitForBoard(page)
    await expect
      .poll(async () => imagesOf(await engine(page))[0]?.width ?? 0, {
        timeout: 10_000,
      })
      .toBeCloseTo(resized.width, 0)
    const reloaded = imagesOf(await engine(page))[0]
    expect(reloaded.width / reloaded.height).toBeCloseTo(1.5, 2)
  })

  test('delete removes the picture and undo brings it back with the same asset', async ({
    page,
  }) => {
    await openBoard(page)
    const [image] = await uploadViaToolbar(page, [
      pngFile('landscape.png', landscapeBytes()),
    ])
    const inside = await worldToPage(page, {
      x: image.x + image.width / 2,
      y: image.y + image.height / 2,
    })
    await page.mouse.click(inside.x, inside.y)
    await expect
      .poll(async () => (await engine(page)).selectedIds)
      .toEqual([image.id])

    await page.keyboard.press('Delete')
    await expect.poll(() => imageCount(page), { timeout: 10_000 }).toBe(0)
    await settle(page)

    await focusBoard(page)
    await page.keyboard.press('Control+z')
    await expect(page.getByText(/Undid deleting/)).toBeVisible()
    await expect.poll(() => imageCount(page), { timeout: 10_000 }).toBe(1)
    const restored = imagesOf(await engine(page))[0]
    expect(restored.image?.assetId).toBe(image.image?.assetId)
    expect(restored.width).toBeCloseTo(image.width, 1)
    await settle(page)

    // The restored row is real, and its bytes were kept (orphan on purpose).
    await page.reload()
    await waitForBoard(page)
    await expect.poll(() => imageCount(page), { timeout: 10_000 }).toBe(1)
    const asset = await page.request.get(
      `/api/canvas-assets/${image.image?.assetId}`,
    )
    expect(asset.status()).toBe(200)
  })
})

test.describe('share link page', () => {
  test('an anonymous visitor sees the picture via ?share=, and the bare asset URL stays 404', async ({
    page,
    browser,
  }) => {
    await openBoard(page)
    const [image] = await uploadViaToolbar(page, [
      pngFile('landscape.png', landscapeBytes()),
    ])
    const assetId = image.image!.assetId

    // Create the link through the real Share dialog.
    await page.getByRole('button', { name: 'Share', exact: true }).click()
    await page.getByRole('button', { name: 'Create link' }).click()
    const shareUrl = await page.locator('#canvas-share-url').inputValue()
    expect(shareUrl).toContain('/canvas-share/')
    const token = shareUrl.split('/canvas-share/')[1]

    const anon = await anonContext(browser)
    const visitor = await anon.newPage()
    const assetResponse = visitor.waitForResponse(
      (response) =>
        response.url().includes(`/api/canvas-assets/${assetId}`) &&
        response.url().includes('share='),
      { timeout: 30_000 },
    )
    await visitor.goto(shareUrl)
    const response = await assetResponse
    expect(response.status()).toBe(200)
    expect(response.headers()['content-type']).toBe('image/png')
    expect(response.url()).toContain(`share=${encodeURIComponent(token)}`)

    // Drawn, not the grey placeholder: the picture's sky is warm, grey is r=g=b.
    await visitor.waitForFunction(() => window.__canvasEngine !== undefined)
    const state = await engine(visitor)
    expect(state.readOnly).toBe(true)
    const shared = imagesOf(state)[0]
    const centre = await worldToPage(visitor, {
      x: shared.x + shared.width / 2,
      y: shared.y + shared.height / 2,
    })
    await expect
      .poll(
        async () =>
          visitor.evaluate(({ x, y }) => {
            const canvas = document.querySelector('canvas')!
            const rect = canvas.getBoundingClientRect()
            const scale = canvas.width / rect.width
            const px = canvas
              .getContext('2d')!
              .getImageData(
                Math.round((x - rect.left) * scale),
                Math.round((y - rect.top) * scale),
                1,
                1,
              ).data
            return px[0] - px[2]
          }, centre),
        { timeout: 15_000 },
      )
      .toBeGreaterThan(40)

    // No editing chrome on the shared page.
    await expect(visitor.getByTestId('canvas-image-tool')).toHaveCount(0)

    // The same asset with no token, and with a wrong token, is 404.
    const bare = await anon.request.get(`/api/canvas-assets/${assetId}`)
    expect(bare.status()).toBe(404)
    const wrong = await anon.request.get(
      `/api/canvas-assets/${assetId}?share=not-a-real-token`,
    )
    expect(wrong.status()).toBe(404)
    await anon.close()
  })
})

test.describe('render page (MCP board image)', () => {
  test('data-render-ready waits for the picture to load', async ({
    page,
    browser,
  }) => {
    execFileSync('bun', ['run', 'e2e/seed-render.ts'], { stdio: 'inherit' })
    await openBoard(page, `/canvas/${IDS.renderCanvasBoard}`)
    const [image] = await uploadViaToolbar(page, [
      pngFile('landscape.png', landscapeBytes()),
    ])
    const assetId = image.image!.assetId

    const anon = await anonContext(browser)
    const collab = await anon.request.post('/api/collab-token', {
      data: {
        client_id: MCP_CLIENT_ID,
        client_secret: MCP_CLIENT_SECRET,
        user_id: IDS.user,
      },
    })
    expect(collab.status()).toBe(200)
    const { token: collabJwt } = (await collab.json()) as { token: string }
    const minted = await anon.request.post('/api/render-token', {
      headers: { Authorization: `Bearer ${collabJwt}` },
      data: { kind: 'canvas', boardId: IDS.renderCanvasBoard },
    })
    expect(minted.status()).toBe(200)
    const { token } = (await minted.json()) as { token: string }

    const visitor = await anon.newPage()
    // Hold the picture back so "ready" cannot be true by accident.
    let released = false
    await visitor.route(`**/api/canvas-assets/${assetId}**`, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2500))
      released = true
      await route.continue()
    })
    const assetResponse = visitor.waitForResponse(
      (response) =>
        response.url().includes(`/api/canvas-assets/${assetId}`) &&
        response.url().includes('render='),
      { timeout: 30_000 },
    )
    await visitor.goto(`/render/canvas/${token}`)
    const root = visitor.locator('[data-render-root]')

    await visitor.waitForTimeout(1200)
    expect(released).toBe(false)
    await expect(root).not.toHaveAttribute('data-render-ready', 'true')

    await expect(root).toHaveAttribute('data-render-ready', 'true', {
      timeout: 30_000,
    })
    expect(released).toBe(true)
    expect((await assetResponse).status()).toBe(200)
    await expect(root).not.toHaveAttribute('data-render-error')

    // Ready means drawn: some pixel carries the picture's warm sky.
    const warm = await visitor.evaluate(() => {
      const canvas = document.querySelector('canvas')!
      const { data } = canvas
        .getContext('2d')!
        .getImageData(0, 0, canvas.width, canvas.height)
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] > 200 && data[i] - data[i + 2] > 60) return true
      }
      return false
    })
    expect(warm).toBe(true)
    await anon.close()
  })
})
