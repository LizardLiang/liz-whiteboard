// e2e/session-cookie.spec.ts
// Real Chromium: login and logout over plain http, at localhost and at this
// machine's LAN address. The Secure flag is decided per request, so a
// plain-http visit must keep working whatever the deployment is configured
// for; a Secure cookie would be dropped by the browser and the user would land
// back on /login with no message.
//
// Over http the cookie is `session_token`, HttpOnly, SameSite=Lax and NOT
// Secure; the `__Host-` name only exists over https (covered through the real
// srvx adapter in src/lib/auth/cookies.test.ts, since a headless run has no
// https origin). Logout must remove the cookie again.
//
// E2E_LAN_URL (for example http://192.168.1.20:3000) names the LAN address of
// the server under test; without it the first private (10.x, 172.16-31.x or
// 192.168.x) IPv4 address of this machine on the BASE_URL port is used. A
// public address is never picked. playwright.config.ts lists that address in
// CLIENT_URL: a deployment signs in only on the addresses it lists.
import { expect, test } from '@playwright/test'
import { BASE_URL, E2E_USER, lanUrl } from './fixtures'
import { plantPlainCookie, signIn } from './helpers'
import type { Page } from '@playwright/test'

test.use({ storageState: { cookies: [], origins: [] } })

async function sessionCookies(page: Page, base: string) {
  return (await page.context().cookies(base)).filter((c) =>
    c.name.endsWith('session_token'),
  )
}

const targets: Array<[string, string | null]> = [
  ['localhost', BASE_URL.replace('127.0.0.1', 'localhost')],
  ['LAN address', lanUrl()],
]

for (const [label, base] of targets) {
  test.describe(`plain-http session cookie at ${label}`, () => {
    test.skip(
      base === null,
      'no private IPv4 address on this machine (set E2E_LAN_URL)',
    )

    test('login sets an HttpOnly, non-Secure session_token and logout clears it', async ({
      page,
    }) => {
      const origin = base as string
      await signIn(page, E2E_USER, { base: origin })
      await page.waitForURL((url) => url.pathname === '/')
      await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible()

      const cookies = await sessionCookies(page, origin)
      expect(cookies).toHaveLength(1)
      expect(cookies[0]).toMatchObject({
        name: 'session_token',
        httpOnly: true,
        secure: false,
        sameSite: 'Lax',
      })

      // A reload with the cookie sent back stays signed in.
      await page.reload()
      await page.waitForLoadState('networkidle')
      await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible()

      await page.getByRole('button', { name: 'Log out' }).click()
      await page.waitForURL((url) => url.pathname === '/login')
      expect(await sessionCookies(page, origin)).toHaveLength(0)

      // The session is really gone: / sends the browser back to /login.
      await page.goto(`${origin}/`)
      await page.waitForURL((url) => url.pathname === '/login')
    })
  })
  test.describe(`a session_token planted for the server-function path at ${label}`, () => {
    test.skip(
      base === null,
      'no private IPv4 address on this machine (set E2E_LAN_URL)',
    )

    // A cookie with Path=/_serverFn is not sent with the page request, so the
    // page loads signed in, and every server-function call carries two plain
    // cookies and is refused. The user must not be told they were inactive,
    // and the server sends no Set-Cookie: it cannot tell the plant from the
    // user's own cookie, so both stay in the jar until the user clears them.
    test('is left alone, and the user is told about the two cookies instead of being told they were inactive', async ({
      page,
    }) => {
      const origin = base as string
      await signIn(page, E2E_USER, { base: origin })
      await page.waitForURL((url) => url.pathname === '/')
      await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible()

      await plantPlainCookie(page.context(), {
        value: 'planted-by-a-sibling',
        domain: new URL(origin).hostname,
        path: '/_serverFn',
      })
      // A server-function URL, so the cookie list includes the Path=/_serverFn plant.
      const callUrl = `${origin}/_serverFn/probe`
      expect(await sessionCookies(page, callUrl)).toHaveLength(2)
      await page.goto(`${origin}/`)
      await page.waitForLoadState('networkidle')

      await expect(
        page.getByText('You have been logged out due to inactivity'),
      ).toHaveCount(0)
      // The sign-in page names the problem, and nothing was cleared.
      await expect(page.getByRole('alert')).toContainText(
        /more than one session cookie/,
      )
      expect(
        (await sessionCookies(page, callUrl)).map((c) => c.path).sort(),
      ).toEqual(['/', '/_serverFn'])
    })
  })
}
