// e2e/issue-board-phone.spec.ts
// Issue pages (board and detail) on a phone: the navigator is hidden unless
// pinned, with the same drawer, pin and unpin controls as whiteboards. From
// 48rem up (768 px at the default font size) the navigator stays docked with
// neither control.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

const PHONE = { width: 390, height: 844 }
const DESKTOP = { width: 1600, height: 1000 }

test.use({ viewport: DESKTOP })

async function createBoard(page: Page): Promise<string> {
  await page.goto('/')
  await page.getByRole('button', { name: /toggle e2e project tree/i }).click()
  await page.getByRole('button', { name: 'New board' }).first().click({
    force: true,
  })
  await page.getByRole('menuitem', { name: 'New Issue board' }).click()
  const name = `E2E Phone ${Date.now()}`
  await page.getByPlaceholder('My Issue Board').fill(name)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page).toHaveURL(/\/issues\//)
  await expect(page.getByRole('heading', { name })).toBeVisible()
  return page.url()
}

/** The project navigator, not the detail page's properties column. */
function navigator(page: Page) {
  return page
    .locator('aside')
    .filter({ has: page.getByRole('link', { name: 'Home' }) })
}

/** The main area starts at the left edge and nothing scrolls sideways. */
async function expectFullWidth(page: Page): Promise<void> {
  await expect(navigator(page)).toHaveCount(0)
  const main = await page.locator('main').boundingBox()
  expect(main).toMatchObject({ x: 0, width: PHONE.width })
}

test('phone: the navigator is hidden on issue pages and can be opened, pinned and unpinned', async ({
  page,
}) => {
  const boardUrl = await createBoard(page)
  await page.setViewportSize(PHONE)
  await page.goto(boardUrl)

  // List page.
  await expectFullWidth(page)
  await page.getByRole('button', { name: /^New issue/ }).click()
  await page.getByLabel('Title').fill('Phone issue')
  await page.keyboard.press('Control+Enter')
  await expect(page.getByRole('dialog')).toBeHidden()
  const row = page.getByTestId('issue-row').filter({ hasText: 'Phone issue' })
  await expect(row).toBeInViewport()

  // The drawer holds the navigator; issue shortcuts stay quiet behind it.
  await page.getByRole('button', { name: 'Show project navigator' }).click()
  const drawer = page.getByTestId('navigator-drawer')
  await expect(drawer.getByRole('link', { name: 'Home' })).toBeVisible()
  await page.keyboard.press('c')
  await expect(page.getByRole('dialog', { name: 'New issue' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()

  // Nor behind a menu opened from the drawer, which renders outside it.
  await page.getByRole('button', { name: 'Show project navigator' }).click()
  await drawer.getByRole('button', { name: /toggle e2e project tree/i }).click()
  await drawer.getByRole('button', { name: 'New board' }).first().click({
    force: true,
  })
  await expect(page.getByRole('menu')).toBeVisible()
  await page.getByRole('menu').focus()
  await page.keyboard.press('c')
  await expect(page.getByRole('dialog', { name: 'New issue' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()

  // Detail page.
  await row.click()
  await expect(page).toHaveURL(/\/issues\/[^/]+\/[0-9a-f-]{36}$/)
  await expectFullWidth(page)
  const title = page.getByRole('textbox', { name: 'Issue title' })
  await expect(title).toHaveValue('Phone issue')
  await expect(title).toBeInViewport()
  // The issue code stays on one line beside the navigator button.
  const code = page
    .getByRole('navigation', { name: 'Breadcrumb' })
    .getByText(/^[A-Z0-9]+-\d+$/)
  expect((await code.boundingBox())?.height).toBeLessThan(30)

  // Pinned, as on a whiteboard: docked with an unpin button, and remembered.
  await page.getByRole('button', { name: 'Show project navigator' }).click()
  await drawer.getByRole('button', { name: 'Pin navigator' }).click()
  await expect(navigator(page)).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Show project navigator' }),
  ).toHaveCount(0)
  await page.reload()
  await expect(navigator(page)).toBeVisible()
  await page.getByRole('button', { name: 'Unpin navigator' }).click()
  await expectFullWidth(page)
  await page.reload()
  await expect(title).toHaveValue('Phone issue')
  await expectFullWidth(page)
})

test('desktop: issue pages keep the docked navigator, with no drawer or unpin button', async ({
  page,
}) => {
  const boardUrl = await createBoard(page)
  for (const pinned of ['false', 'true']) {
    await page.evaluate(
      (value) => localStorage.setItem('navigator-pinned', value),
      pinned,
    )
    await page.goto(boardUrl)
    await expect(page.getByTestId('issue-state-section')).toHaveCount(6)
    await expect(navigator(page)).toBeVisible()
    await expect(
      page.getByRole('button', { name: 'Show project navigator' }),
    ).toHaveCount(0)
    await expect(
      page.getByRole('button', { name: 'Unpin navigator' }),
    ).toHaveCount(0)
    await page.keyboard.press('[')
    await expect(page.getByTestId('navigator-drawer')).toHaveCount(0)
  }
})

test('a large browser font moves the phone layout with the stylesheet, so the navigator stays reachable', async ({
  page,
}) => {
  const boardUrl = await createBoard(page)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Page.enable')
  await cdp.send('Page.setFontSizes', { fontSizes: { standard: 24 } })
  // 48rem is 1152 px at this font size.
  await page.setViewportSize({ width: 1000, height: 800 })
  await page.goto(boardUrl)
  await expect(page.getByTestId('issue-state-section')).toHaveCount(6)
  await expect(navigator(page)).toHaveCount(0)
  await page.getByRole('button', { name: 'Show project navigator' }).click()
  await expect(page.getByTestId('navigator-drawer')).toBeVisible()
})
