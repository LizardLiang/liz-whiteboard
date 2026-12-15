// e2e/issue-board-list.spec.ts
// End-to-end coverage for the issue board's grouped list view: create issues,
// grouping by state, tab and label filters, the single-key quick menus, the
// collapsed-group memory, checkbox selection with the bulk bar, drag onto a
// state section, the right-click delete, and the Manage dialog.
//
// Auth + seed data come from global-setup (storageState). Each test creates
// its own issue board through the sidebar so tests do not share state.
//
// Scenarios (spec-delta .claude/feature/2026-12-15-issue-tracking-board/spec-delta/issue-tracker.md):
//   - "Grouped list view", "States and labels are managed per board"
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
  const name = `E2E List ${Date.now()}`
  await page.getByPlaceholder('My Issue Board').fill(name)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page).toHaveURL(/\/issues\//)
  await expect(page.getByRole('heading', { name })).toBeVisible()
  return name
}

function section(page: Page, label: string): Locator {
  return page
    .getByTestId('issue-state-section')
    .filter({ has: page.getByText(label, { exact: true }) })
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

function row(page: Page, title: string): Locator {
  return page.getByTestId('issue-row').filter({ hasText: title })
}

test.describe('Issue board list view', () => {
  test('creates issues under the default state, filters them, and labels one from the keyboard', async ({
    page,
  }) => {
    await createBoard(page)
    await expect(page.getByText('No issues yet')).toBeVisible()

    await addIssue(page, 'Alpha issue')
    await addIssue(page, 'Beta issue')
    await expect(section(page, 'Todo').getByText('Alpha issue')).toBeVisible()
    await expect(
      section(page, 'Todo').getByText(/^[A-Z][A-Z0-9]{1,4}-01$/),
    ).toBeVisible()
    await expect(
      section(page, 'Todo').getByText(/^[A-Z][A-Z0-9]{1,4}-02$/),
    ).toBeVisible()
    await expect(
      section(page, 'Todo').getByTestId('issue-state-count'),
    ).toHaveText('2')

    // Keyboard cursor: Down places it on the first row (the newest issue, Beta), `t` opens the label menu,
    // typing an unknown name offers to create it and attach it in one step.
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('t')
    const menu = page.getByTestId('issue-quick-menu')
    await expect(menu).toBeVisible()
    await menu.getByRole('combobox').fill('urgent-bug')
    await menu.getByRole('option', { name: /Create "urgent-bug"/ }).click()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('issue-quick-menu')).toBeHidden()
    await expect(
      page.getByTestId('issue-row').first().getByText('urgent-bug'),
    ).toBeVisible()

    // Priority through `p`.
    await page.keyboard.press('p')
    await page
      .getByTestId('issue-quick-menu')
      .getByRole('option', { name: 'High' })
      .click()
    await expect(
      page.getByTestId('issue-row').first().locator('[data-priority="2"]'),
    ).toBeVisible()

    // Tabs: nothing is done yet, so Done is empty and Active keeps both.
    await page.getByRole('tab', { name: 'Done' }).click()
    await expect(page.getByTestId('issue-row')).toHaveCount(0)
    await page.getByRole('tab', { name: 'Active' }).click()
    await expect(page.getByTestId('issue-row')).toHaveCount(2)
    await page.getByRole('tab', { name: 'All' }).click()

    // Label filter keeps only the labelled issue.
    await page.getByRole('combobox', { name: 'Filter by label' }).click()
    await page.getByRole('option', { name: 'urgent-bug' }).click()
    await expect(page.getByTestId('issue-row')).toHaveCount(1)
    await expect(row(page, 'Beta issue')).toBeVisible()

    // Persisted: a reload shows the same label.
    await page.reload()
    await expect(row(page, 'Beta issue').getByText('urgent-bug')).toBeVisible()
  })

  test('remembers collapsed sections per board across a reload', async ({
    page,
  }) => {
    await createBoard(page)
    await addIssue(page, 'Gamma issue')
    await page.getByRole('button', { name: 'Collapse Todo' }).click()
    await expect(row(page, 'Gamma issue')).toBeHidden()
    await page.reload()
    await expect(
      page.getByRole('button', { name: 'Expand Todo' }),
    ).toBeVisible()
    await expect(row(page, 'Gamma issue')).toBeHidden()
    await page.getByRole('button', { name: 'Expand Todo' }).click()
    await expect(row(page, 'Gamma issue')).toBeVisible()
  })

  test('moves issues by drag, by the state menu, and in bulk with shift-select', async ({
    page,
  }) => {
    await createBoard(page)
    await addIssue(page, 'Drag me')
    await addIssue(page, 'Bulk one')
    await addIssue(page, 'Bulk two')

    // Drag a row onto the Testing section.
    const source = row(page, 'Drag me').getByRole('button', {
      name: /Open [A-Z][A-Z0-9]{1,4}-\d+ Drag me/,
    })
    const target = section(page, 'Testing')
    const from = (await source.boundingBox())!
    const to = (await target.boundingBox())!
    await page.mouse.move(from.x + 40, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(from.x + 60, from.y + from.height / 2 + 12, {
      steps: 4,
    })
    await page.mouse.move(to.x + 100, to.y + 8, { steps: 12 })
    await page.mouse.up()
    await expect(section(page, 'Testing').getByText('Drag me')).toBeVisible()

    // Shift-range select the two remaining Todo rows, then bulk move to Done.
    await page.getByRole('checkbox', { name: 'Select Bulk one' }).click()
    await page
      .getByRole('checkbox', { name: 'Select Bulk two' })
      .click({ modifiers: ['Shift'] })
    await expect(page.getByText('2 selected')).toBeVisible()
    await page.getByRole('combobox', { name: 'Move selected to state' }).click()
    await page.getByRole('option', { name: 'Done', exact: true }).click()
    await expect(section(page, 'Done').getByText('Bulk one')).toBeVisible()
    await expect(section(page, 'Done').getByText('Bulk two')).toBeVisible()
    await expect(page.getByText('2 selected')).toBeHidden()

    // "Clear 2 done" removes the completed ones after a confirmation.
    await page.getByRole('button', { name: 'Clear 2 done' }).click()
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Delete' })
      .click()
    await expect(row(page, 'Bulk one')).toBeHidden()
    await expect(row(page, 'Drag me')).toBeVisible()

    await page.reload()
    await expect(section(page, 'Testing').getByText('Drag me')).toBeVisible()
  })

  test('deletes an issue from its right-click menu and manages states and labels', async ({
    page,
  }) => {
    await createBoard(page)
    await addIssue(page, 'Delete me')
    await addIssue(page, 'Keep me')

    await row(page, 'Delete me').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Delete' }).click()
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Delete' })
      .click()
    await expect(row(page, 'Delete me')).toBeHidden()

    // Manage: rename a state, then delete an empty one.
    await page.getByRole('button', { name: 'Manage' }).click()
    const dialog = page.getByRole('dialog')
    const testingName = dialog.getByLabel('Name of state Testing')
    await testingName.fill('QA')
    await testingName.press('Enter')
    await expect(dialog.getByLabel('Name of state QA')).toBeVisible()

    await dialog
      .getByRole('button', { name: 'Delete state Deprecated' })
      .click()
    await dialog
      .getByRole('button', { name: 'Delete state', exact: true })
      .click()
    await expect(dialog.getByLabel('Name of state Deprecated')).toBeHidden()

    // The default state cannot be deleted.
    await expect(
      dialog.getByRole('button', { name: 'Delete state Todo' }),
    ).toBeDisabled()

    await dialog.getByRole('tab', { name: 'Labels' }).click()
    await dialog.getByLabel('New label name').fill('chore')
    await dialog.getByRole('button', { name: 'Add' }).click()
    await expect(dialog.getByLabel('Name of label chore')).toBeVisible()
    await page.keyboard.press('Escape')

    await expect(section(page, 'QA')).toBeVisible()
    await expect(section(page, 'Deprecated')).toHaveCount(0)
    await page.reload()
    await expect(section(page, 'QA')).toBeVisible()
  })
})
