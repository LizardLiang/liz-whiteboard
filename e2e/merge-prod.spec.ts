import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

test.use({ viewport: { width: 1600, height: 1000 }, locale: 'en-US' })
test.skip(!process.env.E2E_PROD_BUILD, 'Requires the production server build')

async function createIssue(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: /toggle e2e project tree/i }).click()
  await page
    .getByRole('button', { name: 'New board' })
    .first()
    .click({ force: true })
  await page.getByRole('menuitem', { name: 'New Issue board' }).click()
  const name = `E2E Merge Prod ${Date.now()}`
  await page.getByPlaceholder('My Issue Board').fill(name)
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page).toHaveURL(/\/issues\//)
  await expect(page.getByRole('heading', { name })).toBeVisible()
  await page.getByRole('button', { name: /^New issue/ }).click()
  await page.getByLabel('Title').fill(name)
  await page.keyboard.press('Control+Enter')
  await expect(page.getByRole('dialog')).toBeHidden()
  await page.getByTestId('issue-row').filter({ hasText: name }).click()
  await expect(page).toHaveURL(/\/issues\/[^/]+\/[0-9a-f-]{36}$/)
}

async function uploadAttachment(page: Page, name: string, buffer: Buffer) {
  const uploaded = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/issue-attachments',
  )
  await page.getByTestId('issue-attachment-input').setInputFiles({
    name,
    mimeType: 'application/octet-stream',
    buffer,
  })
  expect((await uploaded).status()).toBe(201)
  const link = page.getByTestId('issue-attachments').getByRole('link', { name })
  await expect(link).toBeVisible()
  await page.reload()
  await expect(link).toBeVisible()
  const href = await link.getAttribute('href')
  expect(href).toBeTruthy()
  return page.request.get(href!)
}

test('24 MB attachment on the production server', async ({ page }) => {
  await createIssue(page)
  const size = 24 * 1024 * 1024
  const download = await uploadAttachment(
    page,
    'large.bin',
    Buffer.alloc(size, 0x61),
  )
  expect(download.status()).toBe(200)
  expect((await download.body()).length).toBe(size)
})

test('Page and download', async ({ page }) => {
  await createIssue(page)
  const document = await page.request.get(page.url())
  expect(document.status()).toBe(200)
  const directives = document
    .headers()
    ['content-security-policy'].split(';')
    .map((directive) => directive.trim())
  // A note's remote image cannot reach a third-party host.
  expect(directives).toContain("img-src 'self' data: blob:")
  const scriptSrc =
    directives.find((directive) => directive.startsWith('script-src')) ?? ''
  expect(scriptSrc).toMatch(/'nonce-[A-Za-z0-9+/=_-]{16,}'/)

  const download = await uploadAttachment(
    page,
    'policy.bin',
    Buffer.from('attachment'),
  )
  expect(download.status()).toBe(200)
  expect(download.headers()['content-security-policy']).toContain('sandbox')
})
