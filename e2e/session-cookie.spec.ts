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
// public address is never picked: the dev server only trusts LAN origins.
import { networkInterfaces } from 'node:os'
import { expect, test } from '@playwright/test'
import { BASE_URL, E2E_USER } from './fixtures'
import { signIn } from './helpers'
import type { Page } from '@playwright/test'

test.use({ storageState: { cookies: [], origins: [] } })

const PRIVATE_IPV4 =
  /^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/

function lanUrl(): string | null {
  if (process.env.E2E_LAN_URL) return process.env.E2E_LAN_URL
  const port = new URL(BASE_URL).port || '80'
  for (const addresses of Object.values(networkInterfaces())) {
    for (const a of addresses ?? []) {
      if (a.family === 'IPv4' && !a.internal && PRIVATE_IPV4.test(a.address)) {
        return `http://${a.address}:${port}`
      }
    }
  }
  return null
}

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
}
