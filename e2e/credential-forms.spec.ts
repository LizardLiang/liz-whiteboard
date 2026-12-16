// e2e/credential-forms.spec.ts
// The sign-in and register forms must never put a credential in a URL, and a
// `?redirect=` that is not a string must not break either page.
//
// A form with no `method` submits as a GET. Before the page hydrates (slow
// connection, blocked or failed script) the browser does exactly that, and the
// password lands in the address bar, history and server logs. The forms are
// `method="post"`, so a submit without JavaScript sends the body instead.
// JavaScript is switched off here to get that submit deterministically.
//
// The router JSON-parses search values, so `?redirect=123` is a number: it
// must fall back to `/` and not return a 500.
//
// Starts unauthenticated: it exercises the forms themselves.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

test.use({ storageState: { cookies: [], origins: [] } })

const PASSWORD = 'Zx9-NoUrlLeak-Pw!'

async function submitWithoutScript(
  page: Page,
  path: string,
  fields: Array<[string, string]>,
) {
  const urls: Array<string> = []
  page.on('request', (request) => urls.push(request.url()))
  const response = await page.goto(path)
  expect(response?.status()).toBeLessThan(500)
  for (const [label, value] of fields) {
    await page.getByLabel(label, { exact: true }).fill(value)
  }
  const navigation = page
    .waitForNavigation({ waitUntil: 'load' })
    .catch(() => null)
  await page.locator('form button[type="submit"]').click()
  const landed = await navigation
  await page.waitForTimeout(500)
  return { urls, landed, finalUrl: page.url() }
}

for (const scenario of [
  {
    name: '/login',
    path: '/login?redirect=%2F',
    fields: [
      ['Email', 'nobody-js-off@example.com'],
      ['Password', PASSWORD],
    ] as Array<[string, string]>,
  },
  {
    name: '/register',
    path: '/register?redirect=%2F',
    fields: [
      ['Username', 'nobodyjsoff'],
      ['Email', 'nobody-js-off@example.com'],
      ['Password', PASSWORD],
    ] as Array<[string, string]>,
  },
]) {
  test.describe(`${scenario.name} submitted before hydration`, () => {
    test.use({ javaScriptEnabled: false })

    test('no request, redirect or final URL carries the password', async ({
      page,
    }) => {
      const { urls, landed, finalUrl } = await submitWithoutScript(
        page,
        scenario.path,
        scenario.fields,
      )
      for (const url of [...urls, finalUrl]) {
        expect(url).not.toContain('password=')
        expect(url).not.toContain(encodeURIComponent(PASSWORD))
        expect(url).not.toContain(PASSWORD)
      }
      // The native POST ends on a page, not on an error: the sign-in form is back.
      expect(landed?.status()).toBeLessThan(500)
      expect(await page.content()).not.toContain(PASSWORD)
      await expect(page.getByLabel('Password', { exact: true })).toBeVisible()
    })
  })
}

test.describe('a redirect search value that is not a string', () => {
  for (const path of ['/login', '/register']) {
    for (const value of ['123', 'true', 'null', '{}', '[]', '1.5']) {
      test(`${path}?redirect=${value} still shows the form`, async ({
        page,
      }) => {
        const response = await page.goto(
          `${path}?redirect=${encodeURIComponent(value)}`,
        )
        expect(response?.status()).toBeLessThan(500)
        await expect(page.getByLabel('Password', { exact: true })).toBeVisible()
        await expect(page.getByText('Something went wrong')).toHaveCount(0)
      })
    }
  }
})
