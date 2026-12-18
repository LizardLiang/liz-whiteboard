// e2e/issue-attachments.spec.ts
// End-to-end coverage for issue attachments: an image pasted into the create
// dialog before the issue exists is staged, shown inline and attached on create;
// a file attached from the detail page is stored inert and downloads as an
// attachment; SVG is refused. Auth comes from global-setup (storageState).
//
// Scenarios (spec-delta .claude/feature/2026-12-15-issue-tracking-board/spec-delta/issue-tracker.md):
//   - "Paste into a new issue", "Uploaded file has no execute permission",
//     "Active content is refused"
import { execFileSync } from 'node:child_process'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

test.use({ viewport: { width: 1600, height: 1000 } })

// A real 1x1 PNG.
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

async function createBoard(page: Page): Promise<void> {
  await page.goto('/')
  await page.getByRole('button', { name: /toggle e2e project tree/i }).click()
  await page.getByRole('button', { name: 'New board' }).first().click({
    force: true,
  })
  await page.getByRole('menuitem', { name: 'New Issue board' }).click()
  const name = `E2E Attach ${Date.now()}`
  await page.getByPlaceholder('My Issue Board').fill(name)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page).toHaveURL(/\/issues\//)
  await expect(page.getByRole('heading', { name })).toBeVisible()
}

/** How many issues carry this exact title, read from the e2e database by Bun (bun:sqlite). */
function issueCountTitled(title: string): number {
  const out = execFileSync('bun', ['run', 'e2e/count-issues.ts'], {
    env: { ...process.env, ISSUE_TITLE: title },
    encoding: 'utf8',
  })
  if (!/^\d+$/.test(out.trim())) {
    throw new Error(`count-issues printed ${JSON.stringify(out)}`)
  }
  return Number(out.trim())
}

/** Dispatches a paste of one file onto the notes editor, as a screenshot paste does. */
async function pasteFile(
  page: Page,
  file: { name: string; type: string; base64: string },
): Promise<void> {
  await page.locator('.cm-content').first().click()
  await page
    .locator('.cm-content')
    .first()
    .evaluate((el, f) => {
      const bytes = Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0))
      const data = new DataTransfer()
      data.items.add(new File([bytes], f.name, { type: f.type }))
      el.dispatchEvent(
        new ClipboardEvent('paste', {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      )
    }, file)
}

/**
 * Holds every attachment upload (POST) until the test releases it: `release(i)`
 * lets the i-th upload, counted from 0 in the order it was sent, through.
 */
async function holdUploads(page: Page): Promise<{
  release: (index: number) => void
}> {
  const gates = new Map<number, () => void>()
  const released = new Set<number>()
  let sent = 0
  await page.route(/\/api\/issue-attachments(\?|$)/, async (route) => {
    if (route.request().method() === 'POST') {
      const index = sent++
      if (!released.has(index)) {
        await new Promise<void>((resolve) => gates.set(index, resolve))
      }
    }
    await route.continue()
  })
  return {
    release: (index) => {
      released.add(index)
      gates.get(index)?.()
    },
  }
}

test.describe('Issue attachments', () => {
  test('Create while a paste is still uploading waits for it: the issue keeps the attachment (R22-9)', async ({
    page,
  }) => {
    await createBoard(page)
    await page.getByRole('button', { name: /^New issue/ }).click()
    await page.getByLabel('Title').fill('Submitted mid-upload')

    // Hold the upload until the test lets it go.
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route(/\/api\/issue-attachments(\?|$)/, async (route) => {
      if (route.request().method() === 'POST') await held
      await route.continue()
    })
    await pasteFile(page, {
      name: 'late.png',
      type: 'image/png',
      base64: PNG_B64,
    })
    const editor = page.getByRole('dialog').locator('.cm-content')
    await expect(editor).toContainText('uploading')

    // Submitting now must not save the placeholder: the dialog stays open, busy.
    await page.keyboard.press('Control+Enter')
    await page.waitForTimeout(500)
    await expect(page.getByRole('dialog')).toBeVisible()

    release()
    await expect(page.getByRole('dialog')).toBeHidden()
    await page
      .getByTestId('issue-row')
      .filter({ hasText: 'Submitted mid-upload' })
      .click()
    await expect(page).toHaveURL(/\/issues\/[^/]+\/[0-9a-f-]{36}$/)
    await expect(
      page.getByTestId('issue-attachments').getByText('late.png'),
    ).toBeVisible()
    await expect(page.locator('.cm-content')).not.toContainText('uploading')
  })

  test('Closing the dialog while its upload is held creates no issue (R23-1)', async ({
    page,
  }) => {
    await createBoard(page)
    await page.getByRole('button', { name: /^New issue/ }).click()
    await page.getByLabel('Title').fill('Closed mid-upload')
    const uploads = await holdUploads(page)
    await pasteFile(page, {
      name: 'closed.png',
      type: 'image/png',
      base64: PNG_B64,
    })
    await expect(page.getByRole('dialog').locator('.cm-content')).toContainText(
      'uploading',
    )
    await page.keyboard.press('Control+Enter')
    await page.waitForTimeout(300)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toBeHidden()

    uploads.release(0)
    await page.waitForTimeout(1500)
    await expect(
      page.getByTestId('issue-row').filter({ hasText: 'Closed mid-upload' }),
    ).toHaveCount(0)
  })

  test('Leaving the page with Back while its upload is held creates no issue (R24-2)', async ({
    page,
  }) => {
    await createBoard(page)
    await page.getByRole('button', { name: /^New issue/ }).click()
    await page.getByLabel('Title').fill('Back mid-upload')
    const uploads = await holdUploads(page)
    await pasteFile(page, {
      name: 'back.png',
      type: 'image/png',
      base64: PNG_B64,
    })
    await expect(page.getByRole('dialog').locator('.cm-content')).toContainText(
      'uploading',
    )
    await page.keyboard.press('Control+Enter')
    await page.waitForTimeout(300)
    await page.goBack()
    await expect(page).not.toHaveURL(/\/issues\//)
    await expect(page.getByRole('dialog')).toBeHidden()

    uploads.release(0)
    await page.waitForTimeout(1500)
    // Read the database, not the page: a cached board would hide a created issue.
    expect(issueCountTitled('Back mid-upload')).toBe(0)
    await page.goForward()
    await expect(page).toHaveURL(/\/issues\//)
    await expect(
      page.getByTestId('issue-row').filter({ hasText: 'Back mid-upload' }),
    ).toHaveCount(0)
  })

  test('Fields cannot be edited while Create waits for an upload, so what is saved is what was shown (R25-P1)', async ({
    page,
  }) => {
    await createBoard(page)
    const title = `Locked mid-upload ${Date.now()}`
    await page.getByRole('button', { name: /^New issue/ }).click()
    await page.getByLabel('Title').fill(title)
    await page.getByLabel('Milestone').fill('M-before')
    const uploads = await holdUploads(page)
    await pasteFile(page, {
      name: 'locked.png',
      type: 'image/png',
      base64: PNG_B64,
    })
    await expect(page.getByRole('dialog').locator('.cm-content')).toContainText(
      'uploading',
    )
    await page.keyboard.press('Control+Enter')

    // Every input is disabled while Create waits: a change made now would be
    // shown but not saved.
    const dialog = page.getByRole('dialog')
    await expect(page.getByLabel('Title')).toBeDisabled()
    await expect(page.getByLabel('Milestone')).toBeDisabled()
    await expect(page.getByLabel('Start date')).toBeDisabled()
    await expect(page.getByLabel('Due date')).toBeDisabled()
    await expect(dialog.getByRole('combobox', { name: 'State' })).toBeDisabled()
    await expect(
      dialog.getByRole('combobox', { name: 'Priority' }),
    ).toBeDisabled()

    uploads.release(0)
    await expect(dialog).toBeHidden()
    await expect(
      page.getByTestId('issue-row').filter({ hasText: title }),
    ).toHaveCount(1)
    expect(issueCountTitled(title)).toBe(1)
  })

  test('A file pasted after Create was pressed never leaves a placeholder in the issue (R23-2)', async ({
    page,
  }) => {
    await createBoard(page)
    await page.getByRole('button', { name: /^New issue/ }).click()
    await page.getByLabel('Title').fill('Second paste')
    const uploads = await holdUploads(page)
    await pasteFile(page, {
      name: 'first.png',
      type: 'image/png',
      base64: PNG_B64,
    })
    await expect(page.getByRole('dialog').locator('.cm-content')).toContainText(
      'uploading',
    )
    await page.keyboard.press('Control+Enter')
    await page.waitForTimeout(300)
    await pasteFile(page, {
      name: 'second.png',
      type: 'image/png',
      base64: PNG_B64,
    })
    uploads.release(0)
    await expect(page.getByRole('dialog')).toBeHidden()
    await page
      .getByTestId('issue-row')
      .filter({ hasText: 'Second paste' })
      .click()
    await expect(
      page.getByTestId('issue-attachments').getByText('first.png'),
    ).toBeVisible()
    await expect(page.locator('.cm-content')).not.toContainText('uploading')
    await expect(page.locator('.cm-content')).not.toContainText('second.png')
    uploads.release(1)
  })

  test('Paste into a new issue: staged, shown inline, attached when the issue is created', async ({
    page,
  }) => {
    await createBoard(page)
    await page.getByRole('button', { name: /^New issue/ }).click()
    await page.getByLabel('Title').fill('Has a pasted image')

    const uploaded = page.waitForResponse(
      (r) =>
        r.request().method() === 'POST' &&
        new URL(r.url()).pathname === '/api/issue-attachments',
    )
    await pasteFile(page, {
      name: 'pasted.png',
      type: 'image/png',
      base64: PNG_B64,
    })
    const response = await uploaded
    expect(response.status()).toBe(201)
    const stored = (await response.json()) as { id: string; url: string }

    // The placeholder is replaced by the embed and the image renders inline.
    const editor = page.getByRole('dialog').locator('.cm-content')
    await expect(editor).not.toContainText('uploading')
    await expect(editor).toContainText('/api/issue-attachments/')
    // The line under the caret shows raw markdown; move off it to see the image.
    await page.keyboard.press('Enter')
    const image = page
      .getByRole('dialog')
      .locator('img[src*="/api/issue-attachments/"]')
    await expect(image).toBeVisible()
    await expect
      .poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth))
      .toBeGreaterThan(0)

    await page.keyboard.press('Control+Enter')
    await expect(page.getByRole('dialog')).toBeHidden()
    await page
      .getByTestId('issue-row')
      .filter({ hasText: 'Has a pasted image' })
      .click()
    await expect(page).toHaveURL(/\/issues\/[^/]+\/[0-9a-f-]{36}$/)

    // Claimed on create: the strip on the detail page lists it, and it
    // survives a reload.
    const strip = page.getByTestId('issue-attachments')
    await expect(strip.getByText('pasted.png')).toBeVisible()
    await page.reload()
    await expect(
      page.getByTestId('issue-attachments').getByText('pasted.png'),
    ).toBeVisible()
    // The caret starts on the first line, which shows raw markdown; move it to
    // the last (empty) line and the notes render the image.
    await page.locator('.cm-content').click()
    await page.keyboard.press('Control+End')
    await expect(
      page.locator('.cm-md-image img[src*="/api/issue-attachments/"]'),
    ).toBeVisible()

    // Served through the checked route with the hardening headers.
    const got = await page.request.get(stored.url)
    expect(got.status()).toBe(200)
    expect(got.headers()['x-content-type-options']).toBe('nosniff')
    expect(got.headers()['content-security-policy']).toBe(
      "sandbox; default-src 'none'",
    )
    expect(got.headers()['cross-origin-resource-policy']).toBe('same-origin')
    expect(got.headers()['content-type']).toBe('image/png')
  })

  test('A remote image in the notes is shown as a link and never fetched; pages carry an img-src policy', async ({
    page,
  }) => {
    const remote: Array<string> = []
    await page.route('https://tracker.invalid/**', async (route) => {
      remote.push(route.request().url())
      await route.abort()
    })
    await createBoard(page)
    await page.getByRole('button', { name: /^New issue/ }).click()
    await page.getByLabel('Title').fill('Has a remote image')
    await page.locator('.cm-content').first().click()
    await page.keyboard.type('![tracker](https://tracker.invalid/p.png)')
    await page.keyboard.press('Enter')
    await expect(page.locator('.cm-md-image img')).toHaveCount(0)
    await expect(
      page.locator('.cm-md-link', { hasText: 'tracker' }),
    ).toBeVisible()
    expect(remote).toEqual([])

    const home = await page.request.get('/')
    expect(home.headers()['content-security-policy']).toContain(
      "img-src 'self'",
    )
    // The policy only limits images, so the app shell still loads.
    await page.goto('/')
    await expect(
      page.getByRole('button', { name: /toggle e2e project tree/i }),
    ).toBeVisible()
  })

  test('Uploaded file has no execute permission: a script attaches and downloads as attachment', async ({
    page,
  }) => {
    await createBoard(page)
    await page.getByRole('button', { name: /^New issue/ }).click()
    await page.getByLabel('Title').fill('Has a script')
    await page.keyboard.press('Control+Enter')
    await expect(page.getByRole('dialog')).toBeHidden()
    await page
      .getByTestId('issue-row')
      .filter({ hasText: 'Has a script' })
      .click()
    await expect(page).toHaveURL(/\/issues\/[^/]+\/[0-9a-f-]{36}$/)

    await page.getByTestId('issue-attachment-input').setInputFiles({
      name: 'run.sh',
      mimeType: 'text/x-shellscript',
      buffer: Buffer.from('#!/bin/sh\necho hi\n'),
    })
    const link = page
      .getByTestId('issue-attachments')
      .getByRole('link', { name: 'run.sh' })
    await expect(link).toBeVisible()

    const href = await link.getAttribute('href')
    const got = await page.request.get(href!)
    expect(got.status()).toBe(200)
    expect(got.headers()['content-type']).toBe('application/octet-stream')
    expect(got.headers()['content-disposition']).toMatch(/^attachment;/)
    expect(got.headers()['x-content-type-options']).toBe('nosniff')

    // Remove it again.
    await page.getByRole('button', { name: 'Remove run.sh' }).click()
    await expect(link).toBeHidden()
  })

  test('Active content is refused: an SVG is rejected with a message and not listed', async ({
    page,
  }) => {
    await createBoard(page)
    await page.getByRole('button', { name: /^New issue/ }).click()
    await page.getByLabel('Title').fill('No svg here')
    await page.keyboard.press('Control+Enter')
    await expect(page.getByRole('dialog')).toBeHidden()
    await page
      .getByTestId('issue-row')
      .filter({ hasText: 'No svg here' })
      .click()
    await expect(page).toHaveURL(/\/issues\/[^/]+\/[0-9a-f-]{36}$/)

    await page.getByTestId('issue-attachment-input').setInputFiles({
      name: 'logo.svg',
      mimeType: 'image/svg+xml',
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    })
    await expect(
      page.getByText(/SVG, HTML and XML files cannot be attached/),
    ).toBeVisible()
    await expect(
      page.getByTestId('issue-attachments').getByText('logo.svg'),
    ).toHaveCount(0)
  })
})
