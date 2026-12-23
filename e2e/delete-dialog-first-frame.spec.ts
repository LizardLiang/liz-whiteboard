// e2e/delete-dialog-first-frame.spec.ts
// The Delete button of a navigator confirmation dialog takes the pointer from
// the moment the dialog is in the page, for all five things the navigator can
// delete. Auth + seed data come from global-setup (storageState).
//
// Radix turns pointer events off on <body> when a modal dialog mounts and turns
// them back on for the dialog's content one render later. Without the class on
// DialogContent, a click in that first frame lands on the overlay and no
// request is sent.
import { expect, test } from '@playwright/test'
import { IDS } from './fixtures'
import type { Locator, Page } from '@playwright/test'

test.use({ viewport: { width: 1600, height: 1000 } })

interface Kind {
  title: string
  /** Menu item under "New board"; null for folders and projects. */
  menuItem: string | null
  placeholder: string
  deleted: string
}

const KINDS: Array<Kind> = [
  {
    title: 'whiteboard',
    menuItem: 'New ERD board',
    placeholder: 'My Whiteboard',
    deleted: 'Whiteboard deleted',
  },
  {
    title: 'canvas board',
    menuItem: 'New Canvas board',
    placeholder: 'My Canvas Board',
    deleted: 'Canvas board deleted',
  },
  {
    title: 'issue board',
    menuItem: 'New Issue board',
    placeholder: 'My Issue Board',
    deleted: 'Issue board deleted',
  },
  {
    title: 'folder',
    menuItem: null,
    placeholder: 'My Folder',
    deleted: 'Folder deleted',
  },
  {
    title: 'project',
    menuItem: null,
    placeholder: 'My Project',
    deleted: 'Project deleted',
  },
]

async function clickRowAction(page: Page, row: Locator, name: string) {
  const column = page.getByTestId('row-actions-column')
  await page.mouse.move(800, 500)
  await expect(column).toHaveCount(0)
  await row.hover()
  await column.getByRole('button', { name }).click()
}

/**
 * Records, in the same task that inserts the next dialog, what a pointer at the
 * centre of its Delete button would hit.
 */
async function recordFirstHit(page: Page) {
  await page.evaluate(() => {
    const target = window as unknown as { firstHit: Promise<string> }
    target.firstHit = new Promise((done) => {
      const observer = new MutationObserver(() => {
        const dialog = document.querySelector('[role="dialog"]')
        if (!dialog) return
        observer.disconnect()
        const button = [...dialog.querySelectorAll('button')].find(
          (candidate) => candidate.textContent === 'Delete',
        )!
        const box = button.getBoundingClientRect()
        const hit = document.elementFromPoint(
          box.x + box.width / 2,
          box.y + box.height / 2,
        )
        done(
          hit && button.contains(hit)
            ? 'delete button'
            : (hit?.getAttribute('data-slot') ?? String(hit?.tagName)),
        )
      })
      observer.observe(document.body, { childList: true, subtree: true })
    })
  })
}

for (const kind of KINDS) {
  test(`deleting a ${kind.title}: the Delete button takes the pointer in the dialog's first frame`, async ({
    page,
  }) => {
    const sidebar = page.locator('aside')
    const projectRow = sidebar
      .locator('div.group')
      .filter({ has: page.getByText('E2E Project', { exact: true }) })
    const name = `E2E First Frame ${kind.title} ${Date.now()}`

    await page.goto('/')
    await page.getByRole('button', { name: /toggle e2e project tree/i }).click()

    if (kind.title === 'project') {
      await sidebar.getByRole('button', { name: 'Create project' }).click()
    } else if (kind.menuItem) {
      await clickRowAction(page, projectRow, 'New board')
      await page.getByRole('menuitem', { name: kind.menuItem }).click()
    } else {
      await clickRowAction(page, projectRow, 'New Folder')
    }
    await page.getByPlaceholder(kind.placeholder).fill(name)
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)

    // A new board opens on its own page, where the sidebar may be hidden.
    await page.goto('/')
    await page.getByRole('button', { name: /toggle e2e project tree/i }).click()

    const label = sidebar.getByText(name, { exact: true })
    await expect(label).toBeVisible()
    const row = sidebar
      .locator('div.group')
      .filter({ has: page.getByText(name, { exact: true }) })
      .last()

    await recordFirstHit(page)
    await clickRowAction(page, row, 'Delete')
    expect(
      await page.evaluate(
        () => (window as unknown as { firstHit: Promise<string> }).firstHit,
      ),
    ).toBe('delete button')

    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Delete', exact: true })
      .click()
    await expect(page.getByText(kind.deleted, { exact: true })).toBeVisible()
    await page.reload()
    await expect(sidebar.getByText('E2E Project')).toBeVisible()
    await expect(sidebar.getByText(name, { exact: true })).toHaveCount(0)
  })
}

async function createIssueBoard(page: Page, name: string) {
  await page.goto('/')
  await page.getByRole('button', { name: /toggle e2e project tree/i }).click()
  const projectRow = page
    .locator('aside div.group')
    .filter({ has: page.getByText('E2E Project', { exact: true }) })
  await clickRowAction(page, projectRow, 'New board')
  await page.getByRole('menuitem', { name: 'New Issue board' }).click()
  await page.getByPlaceholder('My Issue Board').fill(name)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page).toHaveURL(/\/issues\//)
  await expect(page.getByRole('heading', { name })).toBeVisible()
}

/** Records the pointer events of `selector` in the task that inserts it. */
async function recordFirstPointerEvents(page: Page, selector: string) {
  await page.evaluate((wanted) => {
    const target = window as unknown as { firstEvents: Promise<string> }
    target.firstEvents = new Promise((done) => {
      const observer = new MutationObserver(() => {
        const element = document.querySelector(wanted)
        if (!element) return
        observer.disconnect()
        done(getComputedStyle(element).pointerEvents)
      })
      observer.observe(document.body, { childList: true, subtree: true })
    })
  }, selector)
}

const firstEvents = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { firstEvents: Promise<string> }).firstEvents,
  )

test("an issue's confirmation dialog takes the pointer in its first frame", async ({
  page,
}) => {
  await createIssueBoard(page, `E2E First Frame alert ${Date.now()}`)
  await page.getByRole('button', { name: /^New issue/ }).click()
  await page.getByLabel('Title').fill('Delete me')
  await page.keyboard.press('Control+Enter')
  const row = page.getByTestId('issue-row').filter({ hasText: 'Delete me' })
  await expect(row).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await page.getByRole('checkbox', { name: 'Select Delete me' }).click()
  await page.getByRole('combobox', { name: 'Move selected to state' }).click()
  await page.getByRole('option', { name: 'Done', exact: true }).click()
  const clear = page.getByRole('button', { name: 'Clear 1 done' })
  await expect(clear).toBeVisible()

  await recordFirstPointerEvents(page, '[role="alertdialog"]')
  await clear.click()

  expect(await firstEvents(page)).toBe('auto')
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Delete' })
    .click()
  await expect(row).toBeHidden()
})

test('the navigator drawer takes the pointer in its first frame', async ({
  page,
}) => {
  await page.goto(`/whiteboard/${IDS.whiteboard}?canvas=0`)
  await page.waitForLoadState('networkidle')
  const show = page.getByRole('button', { name: 'Show project navigator' })
  await expect(show).toBeVisible()

  await recordFirstPointerEvents(page, '[data-testid="navigator-drawer"]')
  await show.click()

  expect(await firstEvents(page)).toBe('auto')
})
