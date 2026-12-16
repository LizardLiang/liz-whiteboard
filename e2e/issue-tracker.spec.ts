// e2e/issue-tracker.spec.ts
// One end-to-end journey through the issue tracker, then the read-only check:
// create a board (key TRK) -> create an issue with a pasted image -> list
// grouping with codes -> drag to Testing -> bulk move to Done -> kanban toggle
// and a card drag -> detail autosave -> checkbox toggle -> sub-issue -> manage
// states (delete with reassign) -> reload asserts every change persisted.
// A second test logs in as a VIEWER and checks nothing can be edited.
//
// Auth comes from global-setup (storageState). The viewer project is seeded by
// e2e/seed-issue-viewer.ts (run from beforeAll, under Bun). The Socket.IO push
// only exists in the production build (the dev Vite process has `io` null), so
// persistence is asserted through reloads; the live push is checked against the
// prod build by e2e/issue-realtime-prod.spec.ts under playwright.prod.config.ts.
//
// Scenarios (spec-delta .claude/feature/2026-12-15-issue-tracking-board/spec-delta/issue-tracker.md):
//   - "Grouped list view", "Kanban view toggle", "Notes autosave",
//     "Toggle a task checkbox", "Paste into a new issue",
//     "States and labels are managed per board"
import { execFileSync } from 'node:child_process'
import { expect, test } from '@playwright/test'
import { E2E_VIEWER_USER, IDS } from './fixtures'
import type { Browser, Locator, Page } from '@playwright/test'

test.use({ viewport: { width: 1600, height: 1000 } })

// A real 1x1 PNG.
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const DETAIL_URL = /\/issues\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/

function section(page: Page, label: string): Locator {
  return page
    .getByTestId('issue-state-section')
    .filter({ has: page.getByText(label, { exact: true }) })
}

function column(page: Page, label: string): Locator {
  return page
    .getByTestId('issue-kanban-column')
    .filter({ has: page.getByText(label, { exact: true }) })
}

function row(page: Page, title: string): Locator {
  return page.getByTestId('issue-row').filter({ hasText: title })
}

/** A row by its code; a sub-issue row also names its parent in its text. */
function rowByCode(page: Page, code: string): Locator {
  return page
    .getByTestId('issue-row')
    .filter({ has: page.getByText(code, { exact: true }) })
}

function card(page: Page, title: string): Locator {
  return page.getByTestId('issue-card').filter({ hasText: title })
}

function notes(page: Page): Locator {
  return page.getByTestId('issue-notes-editor').locator('.cm-content')
}

async function addIssue(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: /^New issue/ }).click()
  await page.getByLabel('Title').fill(title)
  await page.keyboard.press('Control+Enter')
  await expect(page.getByRole('dialog')).toBeHidden()
  await expect(row(page, title)).toBeVisible()
}

/** Runs an action and waits for the write it triggers to reach the server. */
async function saved(page: Page, action: () => Promise<void>): Promise<void> {
  const done = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().includes('_serverFn'),
  )
  await action()
  await done
}

async function dragTo(
  page: Page,
  source: Locator,
  target: Locator,
  into: 'section' | 'column',
): Promise<void> {
  const from = (await source.boundingBox())!
  const to = (await target.boundingBox())!
  await page.mouse.move(from.x + 40, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(from.x + 60, from.y + from.height / 2 + 12, {
    steps: 4,
  })
  const x = into === 'column' ? to.x + to.width / 2 : to.x + 100
  const y = into === 'column' ? to.y + 60 : to.y + 8
  await page.mouse.move(x, y, { steps: 12 })
  await page.mouse.up()
}

async function pasteImage(page: Page): Promise<void> {
  await page.locator('.cm-content').first().click()
  await page
    .locator('.cm-content')
    .first()
    .evaluate((el, b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
      const data = new DataTransfer()
      data.items.add(new File([bytes], 'shot.png', { type: 'image/png' }))
      el.dispatchEvent(
        new ClipboardEvent('paste', {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      )
    }, PNG_B64)
}

async function loginAsViewer(browser: Browser): Promise<Page> {
  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
    viewport: { width: 1600, height: 1000 },
  })
  const page = await context.newPage()
  await page.goto('/login')
  await page.waitForLoadState('networkidle')
  const email = page.getByRole('textbox', { name: 'Email' })
  const password = page.getByRole('textbox', { name: 'Password' })
  await email.click()
  await email.pressSequentially(E2E_VIEWER_USER.email)
  await password.click()
  await password.pressSequentially(E2E_VIEWER_USER.password)
  const signIn = page.getByRole('button', { name: 'Sign in' })
  await expect(signIn).toBeEnabled({ timeout: 10_000 })
  await signIn.click()
  await expect
    .poll(
      async () =>
        (await context.cookies()).some(
          (c) => c.name === 'session_token' && c.value.length > 0,
        ),
      { timeout: 15_000 },
    )
    .toBe(true)
  return page
}

test.beforeAll(() => {
  execFileSync('bun', ['run', 'e2e/seed-issue-viewer.ts'], { stdio: 'inherit' })
})

test.describe('Issue tracker journey', () => {
  test('create, paste an image, group, drag, bulk move, kanban, autosave, checkbox, sub-issue, manage states, reload', async ({
    page,
  }) => {
    test.setTimeout(180_000)

    // 1. Create the board with key TRK.
    await page.goto('/')
    await page.getByRole('button', { name: /toggle e2e project tree/i }).click()
    await page.getByRole('button', { name: 'New board' }).first().click({
      force: true,
    })
    await page.getByRole('menuitem', { name: 'New Issue board' }).click()
    const name = `E2E Tracker ${Date.now()}`
    await page.getByPlaceholder('My Issue Board').fill(name)
    await page.getByLabel('Key', { exact: true }).fill('TRK')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(page).toHaveURL(/\/issues\/[0-9a-f-]{36}$/)
    await expect(page.getByRole('heading', { name })).toBeVisible()
    const boardUrl = page.url()
    await expect(page.getByText('No issues yet')).toBeVisible()

    // 2. Create an issue with a pasted image (staged, then claimed on create).
    await page.getByRole('button', { name: /^New issue/ }).click()
    await page.getByLabel('Title').fill('Alpha with image')
    const uploaded = page.waitForResponse(
      (r) =>
        r.request().method() === 'POST' &&
        new URL(r.url()).pathname === '/api/issue-attachments',
    )
    await pasteImage(page)
    expect((await uploaded).status()).toBe(201)
    await expect(page.getByRole('dialog').locator('.cm-content')).toContainText(
      '/api/issue-attachments/',
    )
    await page.keyboard.press('Control+Enter')
    await expect(page.getByRole('dialog')).toBeHidden()
    await expect(row(page, 'Alpha with image')).toBeVisible()
    await addIssue(page, 'Beta bulk')
    await addIssue(page, 'Gamma bulk')

    // 3. List grouping: all three under Todo with their codes.
    await expect(
      section(page, 'Todo').getByText('Alpha with image'),
    ).toBeVisible()
    await expect(
      section(page, 'Todo').getByTestId('issue-state-count'),
    ).toHaveText('3')
    await expect(
      row(page, 'Alpha with image').getByText('TRK-01', { exact: true }),
    ).toBeVisible()
    await expect(
      row(page, 'Gamma bulk').getByText('TRK-03', { exact: true }),
    ).toBeVisible()

    // 4. Drag Alpha onto Testing.
    await dragTo(
      page,
      row(page, 'Alpha with image').getByRole('button', {
        name: /Open TRK-01 Alpha with image/,
      }),
      section(page, 'Testing'),
      'section',
    )
    await expect(
      section(page, 'Testing').getByText('Alpha with image'),
    ).toBeVisible()

    // 5. Bulk move Beta + Gamma to Done.
    await page.getByRole('checkbox', { name: 'Select Beta bulk' }).click()
    await page
      .getByRole('checkbox', { name: 'Select Gamma bulk' })
      .click({ modifiers: ['Shift'] })
    await expect(page.getByText('2 selected')).toBeVisible()
    await page.getByRole('combobox', { name: 'Move selected to state' }).click()
    await page.getByRole('option', { name: 'Done', exact: true }).click()
    await expect(section(page, 'Done').getByText('Beta bulk')).toBeVisible()
    await expect(section(page, 'Done').getByText('Gamma bulk')).toBeVisible()

    // 6. Kanban toggle, then drag Beta from Done to Processing.
    await page.getByRole('radio', { name: 'Board view' }).click()
    await expect(page.getByTestId('issue-kanban-column').first()).toBeVisible()
    await expect(
      column(page, 'Testing').getByText('Alpha with image'),
    ).toBeVisible()
    await dragTo(
      page,
      card(page, 'Beta bulk'),
      column(page, 'Processing'),
      'column',
    )
    await expect(
      column(page, 'Processing').getByText('Beta bulk'),
    ).toBeVisible()
    await expect(column(page, 'Done').getByText('Beta bulk')).toBeHidden()
    await page.getByRole('radio', { name: 'List view' }).click()
    await expect(
      section(page, 'Processing').getByText('Beta bulk'),
    ).toBeVisible()

    // 7. Detail page: autosave notes, checkbox, inline sub-issue.
    await row(page, 'Alpha with image').click()
    await expect(page).toHaveURL(DETAIL_URL)
    const detailUrl = page.url()
    await expect(
      page.getByRole('textbox', { name: 'Issue title' }),
    ).toHaveValue('Alpha with image')
    await expect(
      page.getByTestId('issue-attachments').getByText('shot.png'),
    ).toBeVisible()
    await page.getByRole('textbox', { name: 'Issue title' }).press('Enter')
    await saved(page, () =>
      page.keyboard.insertText('- [ ] first step\n- [ ] second step\n\nend'),
    )
    const checkbox = page
      .getByTestId('issue-notes-editor')
      .locator('input.cm-md-task')
    await expect(checkbox).toHaveCount(2)
    await saved(page, () => checkbox.first().click())
    await expect(checkbox.first()).toBeChecked()

    await page.getByPlaceholder('Add a sub-issue').fill('Alpha child')
    await page.getByPlaceholder('Add a sub-issue').press('Enter')
    await expect(
      page.getByTestId('issue-sub-issues').getByText('Alpha child'),
    ).toBeVisible()

    // 8. Back on the board, delete the Testing state and reassign Alpha to Todo.
    await page.goto(boardUrl)
    await expect(rowByCode(page, 'TRK-01')).toBeVisible()
    await page.getByRole('button', { name: 'Manage', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Delete state Testing' }).click()
    const confirm = dialog.getByRole('alertdialog', {
      name: 'Delete state Testing',
    })
    await expect(confirm).toContainText('1 issue use it')
    await expect(
      confirm.getByRole('button', { name: 'Delete state', exact: true }),
    ).toBeDisabled()
    await confirm.getByRole('combobox', { name: 'Move issues to' }).click()
    await page.getByRole('option', { name: 'Todo', exact: true }).click()
    await confirm
      .getByRole('button', { name: 'Delete state', exact: true })
      .click()
    await expect(dialog.getByLabel('Name of state Testing')).toBeHidden()
    await page.keyboard.press('Escape')
    await expect(section(page, 'Testing')).toHaveCount(0)
    await expect(
      section(page, 'Todo').filter({ has: rowByCode(page, 'TRK-01') }),
    ).toBeVisible()

    // 9. Reload: every change persisted.
    await page.reload()
    await expect(section(page, 'Testing')).toHaveCount(0)
    await expect(
      section(page, 'Todo').filter({ has: rowByCode(page, 'TRK-01') }),
    ).toBeVisible()
    await expect(section(page, 'Todo').getByText('Alpha child')).toBeVisible()
    await expect(
      section(page, 'Processing').getByText('Beta bulk'),
    ).toBeVisible()
    await expect(section(page, 'Done').getByText('Gamma bulk')).toBeVisible()
    await page.goto(detailUrl)
    await notes(page).click()
    await page.keyboard.press('Control+End')
    await expect(checkbox).toHaveCount(2)
    await expect(checkbox.first()).toBeChecked()
    await expect(checkbox.last()).not.toBeChecked()
    await expect(
      page.getByTestId('issue-sub-issues').getByText('Alpha child'),
    ).toBeVisible()
    await expect(
      page.getByTestId('issue-attachments').getByText('shot.png'),
    ).toBeVisible()
  })

  test('VIEWER cannot edit: the board is read-only and the editor controls are absent', async ({
    browser,
  }) => {
    const viewer = await loginAsViewer(browser)
    await viewer.goto(`/issues/${IDS.issueViewerBoard}`)
    await expect(
      viewer.getByRole('heading', { name: 'E2E Viewer Issues' }),
    ).toBeVisible()
    await expect(viewer.getByText('Read-only', { exact: true })).toBeVisible()
    await expect(row(viewer, 'Viewer can read this')).toBeVisible()
    await expect(
      viewer.getByRole('button', { name: /^New issue/ }),
    ).toHaveCount(0)
    await expect(
      viewer.getByRole('button', { name: 'Manage', exact: true }),
    ).toHaveCount(0)
    await expect(viewer.getByRole('checkbox')).toHaveCount(0)

    // The shortcut that opens the create dialog does nothing for a viewer.
    await viewer.keyboard.press('c')
    await expect(viewer.getByRole('dialog')).toHaveCount(0)

    await row(viewer, 'Viewer can read this').click()
    await expect(viewer).toHaveURL(
      new RegExp(`/issues/${IDS.issueViewerBoard}/${IDS.issueViewerIssue}$`),
    )
    await expect(
      viewer.getByRole('textbox', { name: 'Issue title' }),
    ).toBeDisabled()
    await expect(
      viewer.getByRole('combobox', { name: 'Priority' }),
    ).toBeDisabled()
    await viewer.context().close()
  })
})
