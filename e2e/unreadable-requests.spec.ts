// e2e/unreadable-requests.spec.ts
// A request without credentials that the server cannot read is answered 400,
// never 500: on /api/collab-token and on every server function.

import { expect, test } from '@playwright/test'

test.use({ storageState: { cookies: [], origins: [] } })

test('a collab-token body that is not a JSON object is answered 400', async ({
  request,
}) => {
  for (const body of ['null', '5', '[]', '{']) {
    const response = await request.post('/api/collab-token', {
      headers: { 'content-type': 'application/json' },
      data: Buffer.from(body),
    })
    expect(response.status(), body).toBe(400)
  }
})

test('a server-function request that cannot be read is answered 400', async ({
  page,
  baseURL,
}) => {
  // A real server-function address, taken from the sign-in page's own calls.
  const called = page.waitForRequest(
    (request) =>
      request.url().includes('/_serverFn/') && request.method() === 'GET',
  )
  await page.goto('/login')
  const real = await called
  const address = real.url().split('?')[0]
  const headers = {
    'x-tsr-serverfn': 'true',
    'sec-fetch-site': 'same-origin',
    origin: new URL(baseURL!).origin,
  }

  // The same call, sent as the page sends it, still works.
  expect((await page.request.get(real.url(), { headers })).status()).toBe(200)

  for (const payload of ['{', 'null', '5']) {
    const response = await page.request.get(
      `${address}?payload=${encodeURIComponent(payload)}`,
      { headers },
    )
    expect(response.status(), payload).toBe(400)
  }
  const unknown = await page.request.get('/_serverFn/no-such-function', {
    headers,
  })
  expect(unknown.status()).toBe(400)
  // In the form the page's call understands: it rejects with this message.
  expect(await unknown.text()).toContain('The request could not be read')

  // The same call from a page on another site is refused (src/start.ts).
  const foreign = await page.request.get(real.url(), {
    headers: {
      ...headers,
      'sec-fetch-site': 'cross-site',
      origin: 'https://other.example',
    },
  })
  expect(foreign.status()).toBe(403)
})
