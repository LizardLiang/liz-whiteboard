// e2e/issue-realtime.spec.ts
// A second viewer sees a change another viewer made on the same issue board.
//
// The Socket.IO push (`issue:changed`) only exists in the single-process
// production build: under the dev Vite process `io` is null, so nothing is
// broadcast and the second tab learns of the change when it reloads. This spec
// therefore asserts the persisted result through a reload, which holds in both
// processes; the push itself is covered by src/lib/issue-board/handlers.test.ts.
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
  const name = `E2E Live ${Date.now()}`
  await page.getByPlaceholder('My Issue Board').fill(name)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page).toHaveURL(/\/issues\//)
  await expect(page.getByRole('heading', { name })).toBeVisible()
  return name
}

test.describe('Issue board live updates', () => {
  test('Live updates: a second tab shows an issue created in the first, with the page working when no push arrives', async ({
    page,
    context,
  }) => {
    await createBoard(page)
    const boardUrl = page.url()

    const other = await context.newPage()
    await other.goto(boardUrl)
    await expect(other.getByText('No issues yet')).toBeVisible()

    await page.getByRole('button', { name: /^New issue/ }).click()
    await page.getByLabel('Title').fill('Seen by the other tab')
    await page.keyboard.press('Control+Enter')
    await expect(
      page
        .getByTestId('issue-row')
        .filter({ hasText: 'Seen by the other tab' }),
    ).toBeVisible()

    // Dev server: no push, so refresh the second tab. Production: the row
    // appears on its own and the reload changes nothing.
    await other.reload()
    await expect(
      other
        .getByTestId('issue-row')
        .filter({ hasText: 'Seen by the other tab' }),
    ).toBeVisible()
    await other.close()
  })
})
