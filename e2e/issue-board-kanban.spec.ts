// e2e/issue-board-kanban.spec.ts
// End-to-end coverage for the issue board's kanban view: the List | Board
// toggle and its per-board memory, one column per state in position order,
// dragging a card across columns (same move mutation as the list), the shared
// tab and label filters, and the keyboard cursor on cards.
//
// Auth + seed data come from global-setup (storageState). Each test creates
// its own issue board through the sidebar so tests do not share state.
//
// Scenarios (spec-delta .claude/feature/2026-12-15-issue-tracking-board/spec-delta/issue-tracker.md):
//   - "Kanban view toggle" / "Toggle persists"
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
  const name = `E2E Kanban ${Date.now()}`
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

function column(page: Page, label: string): Locator {
  return page
    .getByTestId('issue-kanban-column')
    .filter({ has: page.getByText(label, { exact: true }) })
}

function card(page: Page, title: string): Locator {
  return page.getByTestId('issue-card').filter({ hasText: title })
}

async function switchToBoard(page: Page): Promise<void> {
  await page.getByRole('radio', { name: 'Board view' }).click()
  await expect(page.getByTestId('issue-kanban-column').first()).toBeVisible()
}

test.describe('Issue board kanban view', () => {
  test('Toggle persists: a board switched to kanban reopens in kanban after a reload', async ({
    page,
  }) => {
    await createBoard(page)
    await addIssue(page, 'Persist me')
    // Default is the list.
    await expect(page.getByTestId('issue-state-section').first()).toBeVisible()

    await switchToBoard(page)
    await expect(page.getByTestId('issue-state-section')).toHaveCount(0)
    // One column per state, in position order.
    const names = await page
      .getByTestId('issue-kanban-column')
      .locator('[data-testid="issue-kanban-column-title"]')
      .allTextContents()
    expect(names).toEqual([
      'Backlog',
      'Todo',
      'Processing',
      'Testing',
      'Done',
      'Deprecated',
    ])
    await expect(card(page, 'Persist me')).toBeVisible()
    await expect(
      column(page, 'Todo').getByText(/^[A-Z][A-Z0-9]{1,4}-01$/),
    ).toBeVisible()

    await page.reload()
    await expect(page.getByTestId('issue-kanban-column').first()).toBeVisible()
    await expect(card(page, 'Persist me')).toBeVisible()

    // The toggle goes back to the list and that choice persists too.
    await page.getByRole('radio', { name: 'List view' }).click()
    await expect(page.getByTestId('issue-state-section').first()).toBeVisible()
    await page.reload()
    await expect(page.getByTestId('issue-state-section').first()).toBeVisible()
  })

  test('drags a card to another column, keeps filters shared with the list, and moves by keyboard cursor', async ({
    page,
  }) => {
    await createBoard(page)
    await addIssue(page, 'Drag card')
    await addIssue(page, 'Stay card')
    await switchToBoard(page)

    const source = card(page, 'Drag card')
    const target = column(page, 'Testing')
    const from = (await source.boundingBox())!
    await page.mouse.move(from.x + 40, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(from.x + 60, from.y + from.height / 2 + 12, {
      steps: 4,
    })
    // The row scrolls sideways, and dnd-kit scrolls it further while the
    // pointer is near its edge, which moves the column under the pointer. Keep
    // aiming at where the column is now until it stops moving, then drop.
    let settled = 0
    let last = Number.NaN
    for (let attempt = 0; attempt < 20 && settled < 2; attempt++) {
      const to = (await target.boundingBox())!
      await page.mouse.move(to.x + to.width / 2, to.y + 60, { steps: 6 })
      await page.waitForTimeout(150)
      settled = Math.abs(to.x - last) < 1 ? settled + 1 : 0
      last = to.x
    }
    expect(settled).toBeGreaterThanOrEqual(2)
    await page.mouse.up()
    await expect(column(page, 'Testing').getByText('Drag card')).toBeVisible()
    await expect(column(page, 'Todo').getByText('Drag card')).toBeHidden()
    await expect(
      column(page, 'Testing').getByTestId('issue-kanban-count'),
    ).toHaveText('1')

    // Tabs apply to the board: Done keeps every column but shows no card.
    await page.getByRole('tab', { name: 'Done' }).click()
    await expect(page.getByTestId('issue-kanban-column')).toHaveCount(6)
    await expect(page.getByTestId('issue-card')).toHaveCount(0)
    await page.getByRole('tab', { name: 'Active' }).click()
    await expect(page.getByTestId('issue-card')).toHaveCount(2)
    await page.getByRole('tab', { name: 'All' }).click()

    // Keyboard cursor on cards: Down focuses the first card, `s` opens the state menu.
    // The tab just clicked holds browser focus, and letters belong to a focused tab.
    await page.evaluate(() => (document.activeElement as HTMLElement).blur())
    await page.keyboard.press('ArrowDown')
    await expect(
      page.locator('[data-testid="issue-card"][data-focused="true"]'),
    ).toHaveCount(1)
    await page.keyboard.press('s')
    const menu = page.getByTestId('issue-quick-menu')
    await expect(menu).toBeVisible()
    await menu.getByRole('option', { name: 'Done', exact: true }).click()
    await expect(page.getByTestId('issue-quick-menu')).toBeHidden()
    await expect(column(page, 'Done').getByTestId('issue-card')).toHaveCount(1)

    // Persisted through a reload (the dev server has no Socket.IO, so assert by reload).
    await page.reload()
    await expect(column(page, 'Testing').getByText('Drag card')).toBeVisible()
    await expect(column(page, 'Done').getByTestId('issue-card')).toHaveCount(1)
  })
})
