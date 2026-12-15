// e2e/issue-detail.spec.ts
// End-to-end coverage for the issue detail page and its editor: the full create
// dialog, title/notes autosave (no Save button, survives reload), the
// live-preview editor's clickable task checkbox, side-rail fields, sub-issues
// (add inline, link existing with `l`, set parent with Shift+L, unlink), and
// prev/next navigation. Auth + seed data come from global-setup (storageState);
// each test creates its own issue board through the sidebar.
//
// Scenarios (spec-delta .claude/feature/2026-12-15-issue-tracking-board/spec-delta/issue-tracker.md):
//   - "Notes autosave", "Toggle a task checkbox"
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'

test.use({ viewport: { width: 1600, height: 1000 } })

async function createBoard(page: Page): Promise<string> {
  await page.goto('/')
  await page.getByRole('button', { name: /toggle e2e project tree/i }).click()
  await page.getByRole('button', { name: 'New board' }).first().click({
    force: true,
  })
  await page.getByRole('menuitem', { name: 'New Issue board' }).click()
  const name = `E2E Detail ${Date.now()}`
  await page.getByPlaceholder('My Issue Board').fill(name)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page).toHaveURL(/\/issues\//)
  await expect(page.getByRole('heading', { name })).toBeVisible()
  return name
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

async function openIssue(page: Page, title: string): Promise<void> {
  await page.getByTestId('issue-row').filter({ hasText: title }).click()
  await expect(page).toHaveURL(/\/issues\/[^/]+\/[0-9a-f-]{36}$/)
  await expect(page.getByRole('textbox', { name: 'Issue title' })).toHaveValue(
    title,
  )
}

/** Runs an action and waits for the write it triggers to reach the server. */
async function saved(page: Page, action: () => Promise<void>): Promise<void> {
  const done = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().includes('_serverFn'),
  )
  await action()
  await done
}

function notes(page: Page): Locator {
  return page.getByTestId('issue-notes-editor').locator('.cm-content')
}

test.describe('Issue detail page', () => {
  test('creates an issue with notes, labels, milestone and dates from the full dialog', async ({
    page,
  }) => {
    await createBoard(page)
    await page.getByRole('button', { name: /^New issue/ }).click()
    await page.getByLabel('Title').fill('Full dialog issue')
    await page.locator('.cm-content').click()
    await page.keyboard.type('# Plan\nFirst line')
    await page.getByLabel('Milestone').fill('v1')
    await page.getByLabel('Start date').fill('2026-12-01')
    await page.getByLabel('Due date').fill('2026-12-31')
    // Ctrl+Enter from inside the editor submits and adds no blank line.
    await page.keyboard.press('Control+Enter')
    await expect(page.getByRole('dialog')).toBeHidden()
    await expect(
      page.getByTestId('issue-row').filter({ hasText: 'Full dialog issue' }),
    ).toBeVisible()

    await openIssue(page, 'Full dialog issue')
    await expect(page.getByLabel('Milestone')).toHaveValue('v1')
    await expect(page.getByLabel('Start date')).toHaveValue('2026-12-01')
    await expect(page.getByLabel('Due date')).toHaveValue('2026-12-31')
    await expect(notes(page)).toContainText('First line')
  })

  test('Notes autosave: typing then pausing saves without a Save button and survives reload', async ({
    page,
  }) => {
    await createBoard(page)
    await addIssue(page, 'Autosave me')
    await openIssue(page, 'Autosave me')

    await expect(page.getByRole('button', { name: /^save$/i })).toHaveCount(0)

    // Enter in the title moves to the notes with the caret at the start.
    await page.getByRole('textbox', { name: 'Issue title' }).press('Enter')
    // The autosave response is the only signal that the write landed.
    await saved(page, () => page.keyboard.type('Remember the milk'))
    await expect(notes(page)).toContainText('Remember the milk')

    // Title edit saves too, 600 ms after the last key.
    const title = page.getByRole('textbox', { name: 'Issue title' })
    await saved(page, () => title.fill('Autosave me, renamed'))

    await page.reload()
    await expect(
      page.getByRole('textbox', { name: 'Issue title' }),
    ).toHaveValue('Autosave me, renamed')
    await expect(notes(page)).toContainText('Remember the milk')
  })

  test('Toggle a task checkbox: clicking a rendered checkbox flips the markdown and saves it', async ({
    page,
  }) => {
    await createBoard(page)
    await addIssue(page, 'Checklist')
    await openIssue(page, 'Checklist')

    await page.getByRole('textbox', { name: 'Issue title' }).press('Enter')
    await saved(page, () =>
      page.keyboard.insertText('- [ ] first step\n- [ ] second step\n\nend'),
    )
    // Park the caret on the last line so the task lines render as widgets.
    const checkbox = page
      .getByTestId('issue-notes-editor')
      .locator('input.cm-md-task')
    await expect(checkbox).toHaveCount(2)
    await saved(page, () => checkbox.first().click())
    await expect(checkbox.first()).toBeChecked()

    await page.reload()
    // The caret's own line shows raw markdown; park it on the last line so
    // both task lines render as widgets.
    await notes(page).click()
    await page.keyboard.press('Control+End')
    await expect(checkbox).toHaveCount(2)
    await expect(checkbox.first()).toBeChecked()
    await expect(checkbox.last()).not.toBeChecked()
  })

  test('side rail fields persist and the editor follows dark mode', async ({
    page,
  }) => {
    await createBoard(page)
    await addIssue(page, 'Rail issue')
    await openIssue(page, 'Rail issue')

    await page.getByRole('combobox', { name: 'Priority' }).click()
    await saved(page, () => page.getByRole('option', { name: 'High' }).click())
    await page.getByLabel('Milestone').fill('Beta')
    await saved(page, () => page.getByLabel('Milestone').press('Enter'))
    await saved(page, async () => {
      await page.getByLabel('Due date').fill('2026-06-01')
      await page.getByLabel('Due date').blur()
    })
    await expect(page.getByLabel('Due date')).toHaveValue('2026-06-01')

    await page.reload()
    await expect(page.getByRole('combobox', { name: 'Priority' })).toHaveText(
      /High/,
    )
    await expect(page.getByLabel('Milestone')).toHaveValue('Beta')
    await expect(page.getByLabel('Due date')).toHaveValue('2026-06-01')

    // Dark mode: the editor text takes the theme foreground, not a fixed colour.
    await page.evaluate(() => document.documentElement.classList.add('dark'))
    const color = await notes(page).evaluate((el) => getComputedStyle(el).color)
    await page.evaluate(() => document.documentElement.classList.remove('dark'))
    const light = await notes(page).evaluate((el) => getComputedStyle(el).color)
    expect(color).not.toBe(light)
  })

  test('sub-issues: add inline, link existing with l, set parent with Shift+L, unlink, and prev/next', async ({
    page,
  }) => {
    await createBoard(page)
    await addIssue(page, 'Parent issue')
    await addIssue(page, 'Loose issue')
    await openIssue(page, 'Parent issue')

    // Inline add creates issue 3 under this parent.
    await page.getByPlaceholder('Add a sub-issue').fill('Inline child')
    await page.getByPlaceholder('Add a sub-issue').press('Enter')
    const children = page.getByTestId('issue-sub-issues')
    await expect(children.getByText('Inline child')).toBeVisible()

    // `l` links an existing issue.
    await page.getByRole('heading', { name: 'Sub-issues' }).click()
    await page.keyboard.press('l')
    const menu = page.getByTestId('issue-quick-menu')
    await menu.getByRole('option', { name: /Loose issue/ }).click()
    await expect(children.getByText('Loose issue')).toBeVisible()

    // Unlink the loose one again.
    await children
      .locator('li')
      .filter({ hasText: 'Loose issue' })
      .getByRole('button', { name: /Unlink/ })
      .click()
    await expect(children.getByText('Loose issue')).toBeHidden()

    // Open the inline child: the breadcrumb names the parent; Shift+L re-parents it.
    await children.getByText('Inline child').click()
    await expect(
      page.getByRole('navigation', { name: 'Breadcrumb' }),
    ).toContainText(/[A-Z][A-Z0-9]{1,4}-01/)
    await page.getByRole('heading', { name: 'Sub-issues' }).click()
    await page.keyboard.press('Shift+L')
    await page
      .getByTestId('issue-quick-menu')
      .getByRole('option', { name: /Loose issue/ })
      .click()
    await expect(
      page.getByRole('navigation', { name: 'Breadcrumb' }),
    ).toContainText(/[A-Z][A-Z0-9]{1,4}-02/)

    // Previous / next walk the board's issues.
    await page.getByRole('button', { name: 'Next issue' }).click()
    await expect(page).toHaveURL(/\/issues\/[^/]+\/[0-9a-f-]{36}$/)
  })
})
