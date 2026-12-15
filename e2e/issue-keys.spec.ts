// e2e/issue-keys.spec.ts
// End-to-end coverage for issue board keys and uuid identity: the key is typed
// at board creation (prefilled from the name), issues show as <KEY>-<number>
// padded to the board's highest issued number, the detail page URL holds the
// issue's uuid, a key rename switches every code without breaking the URL, and
// a project cannot hold two boards with the same key.
//
// Auth + seed data come from global-setup (storageState). The wide-codes board
// is seeded by e2e/seed.ts (nextNumber 101); every other test creates its own
// board through the sidebar with a key of its own, so tests do not clash.
//
// Scenarios (spec-delta .claude/feature/2026-12-15-issue-tracking-board/spec-delta/issue-tracker.md,
// requirement "Issues show a board-key code"):
//   - "Two-digit codes", "Codes widen together", "Key rename keeps links",
//     "Key clash in a project"
import { expect, test } from '@playwright/test'
import { IDS } from './fixtures'
import type { Page } from '@playwright/test'

test.use({ viewport: { width: 1600, height: 1000 } })

const UUID_URL = /\/issues\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/

async function openCreateDialog(page: Page): Promise<void> {
  await page.goto('/')
  await page.getByRole('button', { name: /toggle e2e project tree/i }).click()
  await page.getByRole('button', { name: 'New board' }).first().click({
    force: true,
  })
  await page.getByRole('menuitem', { name: 'New Issue board' }).click()
  await expect(
    page.getByRole('heading', { name: 'Create Issue Board' }),
  ).toBeVisible()
}

/** Creates a board; `key` replaces the prefilled key when given. */
async function createBoard(
  page: Page,
  name: string,
  key?: string,
): Promise<void> {
  await openCreateDialog(page)
  await page.getByPlaceholder('My Issue Board').fill(name)
  if (key !== undefined) await page.getByLabel('Key', { exact: true }).fill(key)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page).toHaveURL(/\/issues\/[0-9a-f-]{36}$/)
  await expect(page.getByRole('heading', { name })).toBeVisible()
}

async function addIssue(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: /^New issue/ }).click()
  await page.getByLabel('Title').fill(title)
  await page.keyboard.press('Control+Enter')
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(
    page.getByTestId('issue-row').filter({ hasText: title }),
  ).toBeVisible()
}

async function renameKey(page: Page, key: string): Promise<void> {
  await page.getByRole('button', { name: 'Manage', exact: true }).click()
  await page.getByRole('tab', { name: 'Board' }).click()
  await page.getByLabel('Key', { exact: true }).fill(key)
  await page.getByRole('button', { name: 'Save key' }).click()
}

test.describe('Issue board keys', () => {
  test('Two-digit codes: the key is prefilled from the name, the first issue is KEY-01 and its URL holds the uuid', async ({
    page,
  }) => {
    await openCreateDialog(page)
    await page.getByPlaceholder('My Issue Board').fill('Sippos ERP')
    // A two-word name prefills its initials; the key stays editable.
    await expect(page.getByLabel('Key', { exact: true })).toHaveValue('SE')
    await page.getByLabel('Key', { exact: true }).fill('sip')
    await expect(page.getByLabel('Key', { exact: true })).toHaveValue('SIP')
    await expect(page.getByText('Issues show as SIP-01, SIP-02')).toBeVisible()
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(page).toHaveURL(/\/issues\/[0-9a-f-]{36}$/)

    await addIssue(page, 'First issue')
    const row = page.getByTestId('issue-row').filter({ hasText: 'First issue' })
    await expect(row.getByText('SIP-01', { exact: true })).toBeVisible()

    await row.click()
    await expect(page).toHaveURL(UUID_URL)
    await expect(
      page.getByRole('navigation', { name: 'Breadcrumb' }),
    ).toContainText('SIP-01')
  })

  test('Codes widen together: a board that issued number 100 shows three digits everywhere', async ({
    page,
  }) => {
    await page.goto(`/issues/${IDS.issueWideBoard}`)
    await expect(
      page.getByRole('heading', { name: 'E2E Wide Codes' }),
    ).toBeVisible()
    const first = page
      .getByTestId('issue-row')
      .filter({ hasText: 'Wide first issue' })
    const last = page
      .getByTestId('issue-row')
      .filter({ hasText: 'Wide hundredth issue' })
    await expect(first.getByText('WID-001', { exact: true })).toBeVisible()
    await expect(last.getByText('WID-100', { exact: true })).toBeVisible()

    await first.click()
    await expect(page).toHaveURL(
      new RegExp(`/issues/${IDS.issueWideBoard}/${IDS.issueWideFirst}$`),
    )
    await expect(
      page.getByRole('navigation', { name: 'Breadcrumb' }),
    ).toContainText('WID-001')
  })

  test('Key rename keeps links: the issue shows the new key at the same URL', async ({
    page,
  }) => {
    await createBoard(page, 'Rename board', 'RNA')
    await addIssue(page, 'Renamed issue')
    const row = page
      .getByTestId('issue-row')
      .filter({ hasText: 'Renamed issue' })
    await expect(row.getByText('RNA-01', { exact: true })).toBeVisible()
    await row.click()
    await expect(page).toHaveURL(UUID_URL)
    const issueUrl = page.url()
    await page.goBack()
    await expect(row).toBeVisible()

    await renameKey(page, 'rnb')
    await page.keyboard.press('Escape')
    await expect(row.getByText('RNB-01', { exact: true })).toBeVisible()
    await expect(page.getByText('RNA-01')).toBeHidden()

    await page.goto(issueUrl)
    await expect(page).toHaveURL(issueUrl)
    await expect(
      page.getByRole('textbox', { name: 'Issue title' }),
    ).toHaveValue('Renamed issue')
    await expect(
      page.getByRole('navigation', { name: 'Breadcrumb' }),
    ).toContainText('RNB-01')

    // The key survives a reload.
    await page.reload()
    await expect(
      page.getByRole('navigation', { name: 'Breadcrumb' }),
    ).toContainText('RNB-01')
  })

  test('Key clash in a project: a second board cannot take a key the project already uses', async ({
    page,
  }) => {
    await createBoard(page, 'Clash first', 'CLA')

    // At creation the key field names the board that holds the key.
    await openCreateDialog(page)
    await page.getByPlaceholder('My Issue Board').fill('Clash second')
    await page.getByLabel('Key', { exact: true }).fill('CLA')
    await expect(
      page.getByText('Key CLA is already used by board Clash first'),
    ).toBeVisible()
    await expect(
      page.getByRole('button', { name: 'Create', exact: true }),
    ).toBeDisabled()
    await page.getByLabel('Key', { exact: true }).fill('CLB')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(page).toHaveURL(/\/issues\/[0-9a-f-]{36}$/)
    await expect(
      page.getByRole('heading', { name: 'Clash second' }),
    ).toBeVisible()

    // Renaming onto the taken key is refused with the same message.
    await renameKey(page, 'CLA')
    await expect(
      page.getByText('Key CLA is already used by board Clash first').last(),
    ).toBeVisible()
  })
})
