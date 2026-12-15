// e2e/issue-realtime-prod.spec.ts
// Live push between two browser contexts on the single-process PRODUCTION
// build: a change made in one context appears in the other WITHOUT a reload.
//
// Needs the production server (server.prod.ts), because under the dev Vite
// process the Socket.IO `io` is null and nothing is broadcast (the dev-suite
// counterpart, issue-realtime.spec.ts, reloads instead). Runs under
// playwright.prod.config.ts against E2E_BASE_URL:
//   bun run build
//   PORT=4300 bun run dotenv -e .env.local -- bun run server.prod.ts
//   E2E_BASE_URL=http://localhost:4300 bun run test:e2e:prod
//
// Scenarios (spec-delta .claude/feature/2026-12-15-issue-tracking-board/spec-delta/issue-tracker.md):
//   - "Live updates"
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

test.use({ viewport: { width: 1600, height: 1000 } })

async function createBoard(page: Page): Promise<string> {
  await page.goto('/')
  await page.getByRole('button', { name: /toggle e2e project tree/i }).click()
  await page.getByRole('button', { name: 'New board' }).first().click({
    force: true,
  })
  await page.getByRole('menuitem', { name: 'New Issue board' }).click()
  const name = `E2E Push ${Date.now()}`
  await page.getByPlaceholder('My Issue Board').fill(name)
  await page.getByLabel('Key', { exact: true }).fill('PSH')
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]{36}$/)
  await expect(page.getByRole('heading', { name })).toBeVisible()
  return name
}

test('Live updates: a second context sees a created issue and a state change without reloading', async ({
  page,
  context,
}) => {
  await createBoard(page)
  const boardUrl = page.url()

  // Two separate browser contexts: its own cookies and its own socket.
  const otherContext = await context.browser()!.newContext({
    storageState: await context.storageState(),
    viewport: { width: 1600, height: 1000 },
  })
  const other = await otherContext.newPage()
  await other.goto(boardUrl)
  await expect(other.getByText('No issues yet')).toBeVisible()

  // Created in the first context -> appears in the second, no reload.
  await page.getByRole('button', { name: /^New issue/ }).click()
  await page.getByLabel('Title').fill('Pushed issue')
  await page.keyboard.press('Control+Enter')
  await expect(page.getByRole('dialog')).toBeHidden()
  const pushed = other
    .getByTestId('issue-row')
    .filter({ hasText: 'Pushed issue' })
  await expect(pushed).toBeVisible({ timeout: 8_000 })
  await expect(pushed.getByText('PSH-01', { exact: true })).toBeVisible()

  // State change in the first context -> the second moves the row.
  await page.evaluate(() => (document.activeElement as HTMLElement).blur())
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('s')
  await page
    .getByTestId('issue-quick-menu')
    .getByRole('option', { name: 'Done', exact: true })
    .click()
  await expect(
    other
      .getByTestId('issue-state-section')
      .filter({ has: other.getByText('Done', { exact: true }) })
      .getByText('Pushed issue'),
  ).toBeVisible({ timeout: 8_000 })

  await otherContext.close()
})
