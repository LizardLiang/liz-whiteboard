// e2e/credential-forms.spec.ts
// The sign-in and register forms must never put a credential in a URL, and a
// `?redirect=` that is not a string must not break either page.
//
// Both forms use method="post" and disable their submit buttons until
// hydration. With JavaScript off, pressing Enter must leave the page in place
// without sending a navigation request. Login takes an email and password;
// registration takes a username and email for email-link sign-up.
//
// The router JSON-parses search values, so `?redirect=123` is a number: it
// must fall back to `/` and not return a 500.
//
// Starts unauthenticated and exercises the public forms themselves.
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

test.use({
  storageState: { cookies: [], origins: [] },
  viewport: { width: 1600, height: 900 },
})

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
  const initialUrl = page.url()
  const navigationRequests: Array<string> = []
  page.on('request', (request) => {
    if (request.isNavigationRequest()) {
      navigationRequests.push(`${request.method()} ${request.url()}`)
    }
  })
  for (const [label, value] of fields) {
    await page.getByLabel(label, { exact: true }).fill(value)
  }
  await expect(page.locator('form button[type="submit"]')).toBeDisabled()
  await expect(page.locator('form')).toHaveAttribute('method', 'post')
  const lastField = page.getByLabel(fields[fields.length - 1][0], {
    exact: true,
  })
  await lastField.press('Enter')
  // A native submit would send its navigation request well within this window.
  await page.waitForTimeout(1500)
  expect(navigationRequests).toEqual([])
  expect(page.url()).toBe(initialUrl)
  await expect(lastField).toBeVisible()
  return { urls, finalUrl: page.url() }
}

for (const scenario of [
  {
    name: '/login',
    path: '/login?redirect=%2F',
    fieldName: 'password',
    credential: PASSWORD,
    fields: [
      ['Email', 'nobody-js-off@example.com'],
      ['Password', PASSWORD],
    ] as Array<[string, string]>,
  },
  {
    name: '/register',
    path: '/register?redirect=%2F',
    fieldName: 'email',
    credential: 'nobody-js-off@example.com',
    fields: [
      ['Username', 'nobodyjsoff'],
      ['Email', 'nobody-js-off@example.com'],
    ] as Array<[string, string]>,
  },
]) {
  test.describe(`${scenario.name} submitted with JavaScript off (as before hydration)`, () => {
    test.use({ javaScriptEnabled: false })

    test(`Enter does not navigate or expose the ${scenario.fieldName} in URLs or page content`, async ({
      page,
    }) => {
      const { urls, finalUrl } = await submitWithoutScript(
        page,
        scenario.path,
        scenario.fields,
      )
      for (const url of [...urls, finalUrl]) {
        expect(url).not.toContain(`${scenario.fieldName}=`)
        expect(url).not.toContain(encodeURIComponent(scenario.credential))
        expect(url).not.toContain(scenario.credential)
      }
      const content = await page.content()
      expect(content).not.toContain(scenario.credential)
      expect(content).not.toContain(encodeURIComponent(scenario.credential))
      expect(content).not.toContain(`${scenario.fieldName}=`)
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
        await expect(
          page.getByLabel(path === '/register' ? 'Email' : 'Password', {
            exact: true,
          }),
        ).toBeVisible()
        await expect(page.getByText('Something went wrong')).toHaveCount(0)
      })
    }
  }
})
