// e2e/issue-board-zh-TW.spec.ts
// The issue screens for a zh-TW browser: board, list, detail, create, manage
// and shortcuts dialogs are Traditional Chinese, and text written by users (and
// the stored state names) is shown as typed.
//
// Spec-delta: sign-in-and-tokens.md, "Issue screens follow the chosen
// language", scenario "Traditional Chinese".
//
// Set ZH_SHOTS_DIR to also save screenshots at 1600 px and at phone width.
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { BASE_URL, STORAGE_STATE } from './fixtures'
import type { Page } from '@playwright/test'

const SHOTS = process.env.ZH_SHOTS_DIR

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return
  await page.screenshot({
    path: join(SHOTS, `${name}.png`),
    animations: 'disabled',
  })
  if (!name.endsWith('-390')) return
  // Issue pages keep the navigator pinned, which covers most of a phone
  // screen. A second picture without it shows whether the issue text fits.
  const hidden = await page.addStyleTag({
    content: 'aside:has(> nav) { display: none !important }',
  })
  await page.screenshot({
    path: join(SHOTS, `${name}-navigator-hidden.png`),
    animations: 'disabled',
  })
  await hidden.evaluate((node) => (node as Element).remove())
}

async function createIssue(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: /^新增議題/ }).click()
  await page.getByLabel('標題').fill(title)
  await page.keyboard.press('Control+Enter')
  await expect(page.getByRole('dialog')).toBeHidden()
}

/** The dialogs of the board page and the detail page, each with a screenshot. */
async function tour(page: Page, width: number, title: string): Promise<void> {
  await expect(
    page.getByTestId('issue-row').filter({ hasText: title }),
  ).toBeVisible()
  await shot(page, `list-${width}`)

  await page.getByRole('button', { name: /^新增議題/ }).click()
  const create = page.getByRole('dialog', { name: '新增議題' })
  await expect(create).toBeVisible()
  await expect(create.getByText('按 Ctrl+Enter 建立。')).toBeVisible()
  await expect(create.getByLabel('標題')).toBeVisible()
  await expect(create.getByRole('combobox', { name: '狀態' })).toBeVisible()
  await expect(
    create.getByRole('combobox', { name: '優先順序' }),
  ).toContainText('無優先順序')
  await expect(create.getByLabel('里程碑')).toBeVisible()
  await expect(create.getByLabel('開始日期')).toBeVisible()
  await expect(create.getByLabel('截止日期')).toBeVisible()
  await expect(create.getByRole('button', { name: '建立議題' })).toBeVisible()
  await shot(page, `create-dialog-${width}`)
  await page.keyboard.press('Escape')
  await expect(create).toBeHidden()

  await page.getByRole('button', { name: '鍵盤快速鍵' }).click()
  const shortcuts = page.getByRole('dialog', { name: '鍵盤快速鍵' })
  await expect(shortcuts.getByText('設定優先順序')).toBeVisible()
  await shot(page, `shortcuts-${width}`)
  await page.keyboard.press('Escape')
  await expect(shortcuts).toBeHidden()

  await page.getByRole('button', { name: '管理', exact: true }).click()
  const manage = page.getByRole('dialog', { name: '管理看板' })
  await expect(manage.getByRole('tab', { name: '狀態' })).toBeVisible()
  // State names are stored data: a new board's states stay as they were saved.
  await expect(manage.getByLabel('狀態「Todo」的名稱')).toHaveValue('Todo')
  await shot(page, `manage-states-${width}`)
  await manage.getByRole('tab', { name: '標籤' }).click()
  await expect(manage.getByText('目前沒有標籤。')).toBeVisible()
  await shot(page, `manage-labels-${width}`)
  await manage.getByRole('tab', { name: '看板' }).click()
  await expect(manage.getByLabel('代號')).toBeVisible()
  await expect(manage.getByRole('button', { name: '儲存代號' })).toBeVisible()
  await shot(page, `manage-board-tab-${width}`)
  await page.keyboard.press('Escape')
  await expect(manage).toBeHidden()

  await page.getByRole('radio', { name: '看板檢視' }).click()
  await expect(page.getByTestId('issue-card').first()).toBeVisible()
  await shot(page, `kanban-${width}`)
  await page.getByRole('radio', { name: '清單檢視' }).click()

  await page.getByRole('button', { name: new RegExp(`開啟.*${title}`) }).click()
  await expect(page.getByLabel('議題標題')).toHaveValue(title)
  await expect(page.getByRole('heading', { name: '子議題' })).toBeVisible()
  await expect(page.getByRole('heading', { name: '附件' })).toBeVisible()
  await expect(page.getByRole('button', { name: '更多動作' })).toBeVisible()
  await expect(page.getByRole('button', { name: '上一個議題' })).toBeVisible()
  await expect(page.getByLabel('截止日期')).toBeVisible()
  await expect(page.getByText(/^建立者：/)).toBeVisible()
  await shot(page, `detail-${width}`)
}

test('Traditional Chinese: issue board, detail and dialogs are translated and user text is unchanged', async ({
  browser,
}) => {
  // `tour` runs at both widths; board creation and the empty board at 1600 only.
  test.setTimeout(150_000)
  const context = await browser.newContext({
    baseURL: BASE_URL,
    locale: 'zh-TW',
    storageState: STORAGE_STATE,
    viewport: { width: 1600, height: 1000 },
  })
  const page = await context.newPage()
  await page.goto('/')
  await page.getByRole('button', { name: '展開或收合 E2E Project' }).click()
  await page.getByRole('button', { name: '新增看板' }).first().click({
    force: true,
  })
  await page.getByRole('menuitem', { name: '新增議題看板' }).click()
  const name = `Sprint ${Date.now()}`
  await expect(page.getByRole('dialog', { name: '建立議題看板' })).toBeVisible()
  await page.getByPlaceholder('我的議題看板').fill(name)
  await shot(page, 'create-board-1600')
  await page.getByRole('button', { name: '建立', exact: true }).click()
  await expect(page).toHaveURL(/\/issues\//)
  await expect(page.getByRole('heading', { name })).toBeVisible()
  const boardUrl = page.url()

  for (const tab of ['全部', '進行中', '已完成', '來自 AI']) {
    await expect(page.getByRole('tab', { name: tab })).toBeVisible()
  }
  await expect(
    page.getByText('目前沒有議題。請按 c 或點選「新增議題」'),
  ).toBeVisible()

  const title = 'Alpha issue 使用者文字'
  await createIssue(page, title)
  await expect(
    page.getByTestId('issue-state-section').filter({ hasText: 'Todo' }),
  ).toContainText(title)
  await tour(page, 1600, title)

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(boardUrl)
  await tour(page, 390, title)

  await context.close()
})
