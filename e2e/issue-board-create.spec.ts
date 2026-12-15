// e2e/issue-board-create.spec.ts
// End-to-end coverage for the issue board kind in the navigator: create it
// from the sidebar menu, open its own route, rename it, move it into a folder
// by drag-and-drop, and delete it. Auth + seed data come from global-setup
// (storageState) — "E2E Project", owned by the seeded ADMIN user.
//
// Scenarios (spec-delta .claude/feature/2026-12-15-issue-tracking-board/spec-delta/issue-tracker.md):
//   - "Issue board is a navigator board kind": create, rename, move, delete
//   - a new board is seeded with six states and no issues
//
// The sidebar is part of the persistent shell, so the row appearing without a
// reload proves the query-cache invalidation, not a fresh page load.
import { expect, test } from '@playwright/test'

test.use({ viewport: { width: 1600, height: 1000 } })

test.describe('Navigator: create, rename, move, and delete an issue board', () => {
  test('creates an issue board from the sidebar menu, opens it, renames it, drags it into a folder, and deletes it', async ({
    page,
  }) => {
    const sidebar = page.locator('aside')

    await page.goto('/')
    await page.getByRole('button', { name: /toggle e2e project tree/i }).click()

    // { force: true } on hover-revealed row actions: they only become visible
    // on a real :hover of their `.group` ancestor, which is fragile across a
    // long multi-step test; the control's presence is what is verified.
    await page.getByRole('button', { name: 'New board' }).first().click({
      force: true,
    })
    await page.getByRole('menuitem', { name: 'New Issue board' }).click()
    await expect(
      page.getByRole('heading', { name: 'Create Issue Board' }),
    ).toBeVisible()

    const boardName = `E2E Issues ${Date.now()}`
    await page.getByPlaceholder('My Issue Board').fill(boardName)
    await page.getByRole('button', { name: 'Create', exact: true }).click()

    // Navigates to /issues/$boardId and the board renders with six empty states.
    await expect(page).toHaveURL(/\/issues\//)
    await expect(page.getByRole('heading', { name: boardName })).toBeVisible()
    await expect(page.getByTestId('issue-state-section')).toHaveCount(6)
    for (const label of [
      'Backlog',
      'Todo',
      'Processing',
      'Testing',
      'Done',
      'Deprecated',
    ]) {
      await expect(
        page.getByTestId('issue-state-section').filter({ hasText: label }),
      ).toHaveCount(1)
    }
    await expect(page.getByText('No issues yet')).toBeVisible()

    const sidebarBoardLink = sidebar.getByRole('link', {
      name: boardName,
      exact: true,
    })
    await expect(sidebarBoardLink).toBeVisible()
    await expect(sidebarBoardLink).toHaveAttribute('href', /\/issues\//)

    // ── Rename ──
    const boardRow = sidebarBoardLink.locator('xpath=..')
    await boardRow.getByRole('button', { name: 'Rename' }).click({
      force: true,
    })
    await expect(
      page.getByRole('heading', { name: 'Rename Issue Board' }),
    ).toBeVisible()

    const renamedBoardName = `${boardName} Renamed`
    await page.locator('#issue-board-rename').fill(renamedBoardName)
    await page.getByRole('button', { name: 'Save' }).click()
    await expect(page.getByText('Issue board updated!').last()).toBeVisible()

    await expect(
      sidebar.getByRole('link', { name: renamedBoardName, exact: true }),
    ).toBeVisible()
    await expect(
      sidebar.getByRole('link', { name: boardName, exact: true }),
    ).toHaveCount(0)

    // ── Move into a folder ──
    const folderName = `E2E Issues Folder ${Date.now()}`
    await page.getByRole('button', { name: 'New Folder' }).first().click({
      force: true,
    })
    await expect(
      page.getByRole('heading', { name: 'Create Folder' }),
    ).toBeVisible()
    await page.getByPlaceholder('My Folder').fill(folderName)
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(page.getByText('Folder created!')).toBeVisible()

    const renamedBoardLink = sidebar.getByRole('link', {
      name: renamedBoardName,
      exact: true,
    })
    const folderRow = sidebar
      .locator('div.group')
      .filter({ hasText: folderName })
    await expect(folderRow).toBeVisible()

    // Native HTML5 drag-and-drop (draggable + dataTransfer), so
    // Locator.dragTo is the matching driver.
    // Wait for the move's own server round-trip: the rename toast is still on
    // screen, so a toast assertion alone can pass before the move finishes, and
    // the move's onSuccess then resets the dialog state and closes the Delete
    // dialog opened below.
    await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === 'POST' && res.url().includes('_serverFn'),
      ),
      renamedBoardLink.dragTo(folderRow),
    ])
    await expect(page.getByText('Issue board updated!').last()).toBeVisible()

    // The move landed server-side: expanding the folder shows the board
    // nested under it with its route link intact.
    const sidebarFolderRow = sidebar
      .locator('div.group')
      .filter({ hasText: folderName })
    await sidebarFolderRow.locator('button:not([title])').click({
      force: true,
    })

    const movedBoardLink = sidebar.getByRole('link', {
      name: renamedBoardName,
      exact: true,
    })
    await expect(movedBoardLink).toBeVisible()
    await expect(movedBoardLink).toHaveAttribute('href', /\/issues\//)

    // ── Delete ──
    const movedBoardRow = movedBoardLink.locator('xpath=..')
    await movedBoardRow.getByRole('button', { name: 'Delete' }).click({
      force: true,
    })

    const deleteDialog = page.getByRole('dialog')
    await expect(
      deleteDialog.getByRole('heading', { name: 'Delete Issue Board' }),
    ).toBeVisible()
    // force: the dialog's open animation keeps Playwright's stability check
    // from settling on a slow dev server; the dialog is already asserted visible.
    await deleteDialog
      .getByRole('button', { name: 'Delete', exact: true })
      .click({ force: true })
    await expect(page.getByText('Issue board deleted')).toBeVisible()

    await expect(
      page.getByRole('link', { name: renamedBoardName, exact: true }),
    ).toHaveCount(0)

    // ── Clean up the folder so the suite can run again against the same DB ──
    await sidebarFolderRow.getByRole('button', { name: 'Delete' }).click({
      force: true,
    })
    await expect(
      page.getByRole('heading', { name: 'Delete Folder' }),
    ).toBeVisible()
    await page
      .getByRole('dialog')
      .getByRole('button', { name: 'Delete', exact: true })
      .click({ force: true })
    await expect(page.getByText('Folder deleted')).toBeVisible()
    await expect(sidebar.getByText(folderName)).toHaveCount(0)
  })
})