// e2e/table-reference-connect.spec.ts
// Reference-to-reference relationships and the retarget dialog count.
//
// Local board "E2E RefRef Local" holds two reference nodes (orders, customers)
// and a real `invoices` table (see e2e/seed-table-reference-connect.ts). Auth
// comes from global-setup (storageState).
//
// 1. Retarget dialog: it shows how many relationships the chosen columns
//    delete, and the number follows the selection as it changes.
// 2. Drag a column of one reference to a column of the other, confirm the
//    cardinality dialog, and assert the relationship survives a reload.
import { execFileSync } from 'node:child_process'
import { expect, test } from '@playwright/test'
import { IDS, clickZoomMenuItem } from './fixtures'

test.use({ viewport: { width: 1600, height: 1000 } })

// Playwright's runner is Node and cannot open bun:sqlite — seed through Bun.
test.beforeEach(() => {
  execFileSync('bun', ['run', 'e2e/seed-table-reference-connect.ts'], {
    stdio: 'inherit',
  })
})

const BOARD = `/whiteboard/${IDS.rcLocalWhiteboard}`

test('retarget warning counts only the relationships that will be deleted', async ({
  page,
}) => {
  await page.goto(BOARD)
  const ordersNode = page.getByTestId(`external-table-node-${IDS.rcRefOrders}`)
  await expect(ordersNode).toBeVisible()
  await expect(page.locator('.react-flow__edge')).toHaveCount(2)

  await clickZoomMenuItem(page, 'Fit to screen')
  await ordersNode.click()
  await page.getByTestId(`reference-retarget-${IDS.rcRefOrders}`).click()

  // The picker opens preselected on the live columns (id, customer_id) at the
  // column step; the dead stub is not preselected, so only its relationship is
  // dropped.
  const picker = page.getByRole('dialog')
  await expect(picker.getByText(/deletes 1 relationship\b/i)).toBeVisible()

  // Un-pick customer_id (no line on it): the count stays 1. Un-pick id too:
  // the line on the live `id` stub is then deleted as well.
  await picker.getByText('customer_id').click()
  await expect(picker.getByText(/deletes 1 relationship\b/i)).toBeVisible()
  await picker.getByText('id', { exact: true }).click()
  await expect(picker.getByText(/deletes 2 relationships/i)).toBeVisible()
  await picker.getByText('id', { exact: true }).click()
  await expect(picker.getByText(/deletes 1 relationship\b/i)).toBeVisible()

  // Apply it: the server deletes the same single relationship the picker
  // warned about, and the line on the live `id` stub stays.
  await picker.getByRole('button', { name: 'Change reference' }).click()
  await expect(
    page.getByText('Reference changed — 1 relationship removed'),
  ).toBeVisible()
  await page.reload()
  await expect(ordersNode).toBeVisible()
  await expect(page.locator('.react-flow__edge')).toHaveCount(1)
})

test('draw a relationship between two reference nodes and keep it after reload', async ({
  page,
}) => {
  await page.goto(BOARD)
  const ordersNode = page.getByTestId(`external-table-node-${IDS.rcRefOrders}`)
  const customersNode = page.getByTestId(
    `external-table-node-${IDS.rcRefCustomers}`,
  )
  await expect(ordersNode).toBeVisible()
  await expect(customersNode).toBeVisible()
  await expect(page.locator('.react-flow__edge')).toHaveCount(2)
  await clickZoomMenuItem(page, 'Fit to screen')

  const handleBox = async (selector: string) => {
    const box = await page.locator(selector).first().boundingBox()
    if (!box) throw new Error(`no box for ${selector}`)
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  }

  // orders.customer_id (source) -> customers.id (target)
  const from = await handleBox(
    `[data-handleid="${IDS.rcRefOrders}__${IDS.rcStubOrdersCustomerId}__left__source"]`,
  )
  const to = await handleBox(
    `[data-handleid="${IDS.rcRefCustomers}__${IDS.rcStubCustomersId}__left__target"]`,
  )

  // Enter the column row first: the source handle only becomes interactive
  // while its row is hovered.
  await page.mouse.move(from.x + 120, from.y)
  await page.mouse.move(from.x + 20, from.y)
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 8 })
  await page.mouse.move(to.x, to.y, { steps: 8 })
  await page.mouse.up()

  await page.getByRole('button', { name: 'Create' }).click()
  await expect(page.locator('.react-flow__edge')).toHaveCount(3)

  // It is a stored row, not paint: it survives a reload.
  await page.reload()
  await expect(
    page.getByTestId(`external-table-node-${IDS.rcRefOrders}`),
  ).toBeVisible()
  await expect(page.locator('.react-flow__edge')).toHaveCount(3)
})
