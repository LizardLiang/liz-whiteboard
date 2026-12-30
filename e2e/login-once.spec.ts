// e2e/login-once.spec.ts
// After a session ends, ONE sign-in is enough, however it ended. A request
// that fails late must not put the "session expired" dialog over the sign-in
// form, and /login must never become the page to return to.
//
// Signs in through the real form, so it starts unauthenticated.
import { expect, test } from '@playwright/test'
import { E2E_USER, IDS, markTourSeen } from './fixtures'
import { signIn } from './helpers'
import type { BrowserContext, Page, Request } from '@playwright/test'

test.use({ storageState: { cookies: [], origins: [] } })

// The first-visit tour on a whiteboard is a dialog too, and is not under test.
test.beforeEach(({ context }) => markTourSeen(context))

/** How long no server function may start or finish before the page is settled. */
const QUIET_MS = 1500

/**
 * Follows the page's server-function calls. The returned function watches until
 * they have been quiet for QUIET_MS, asserting at every look that no dialog
 * covers the page: a late 401 opens one only after its response arrives.
 */
function watchServerCalls(page: Page) {
  const pending = new Set<Request>()
  let lastChange = Date.now()
  let seen = 0
  const done = (request: Request) => {
    if (pending.delete(request)) lastChange = Date.now()
  }
  page.on('request', (request) => {
    if (!request.url().includes('/_serverFn/')) return
    seen++
    pending.add(request)
    lastChange = Date.now()
  })
  page.on('requestfinished', done)
  page.on('requestfailed', done)

  return async function expectNoDialogWhileSettling() {
    const start = Date.now()
    await expect(async () => {
      expect(await page.getByRole('dialog').count()).toBe(0)
      expect(pending.size).toBe(0)
      expect(Date.now() - Math.max(start, lastChange)).toBeGreaterThan(QUIET_MS)
    }).toPass({ intervals: [100], timeout: 20_000 })
    expect(seen, 'no server-function call was seen').toBeGreaterThan(0)
  }
}

/** Fills the sign-in form the page already shows and submits it once. */
async function submitSignInForm(page: Page) {
  await page.waitForLoadState('networkidle')
  await page.getByRole('textbox', { name: 'Email' }).fill(E2E_USER.email)
  await page.getByRole('textbox', { name: 'Password' }).fill(E2E_USER.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
}

/** The one sign-in was enough: an authenticated page, with nothing over it. */
async function expectSignedInAt(
  page: Page,
  pathname: string,
  expectNoDialogWhileSettling: () => Promise<void>,
) {
  await page.waitForURL((url) => url.pathname === pathname)
  await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible()
  await expectNoDialogWhileSettling()
  expect(new URL(page.url()).pathname).toBe(pathname)
}

/** The sign-in form is shown, and stays uncovered while late requests settle. */
async function expectUncoveredSignInForm(
  page: Page,
  expectNoDialogWhileSettling: () => Promise<void>,
) {
  await page.waitForURL((url) => url.pathname === '/login')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  await expectNoDialogWhileSettling()
}

/** What TanStack Query reacts to when the user comes back to the tab. */
const refocusTab = (page: Page) =>
  page.evaluate(() => {
    window.dispatchEvent(new Event('visibilitychange'))
  })

interface Ending {
  name: string
  /** Ends the session and leaves the page on the sign-in form. */
  end: (
    page: Page,
    context: BrowserContext,
    expectNoDialogWhileSettling: () => Promise<void>,
  ) => Promise<void>
  /** Where the one sign-in lands, given the page the session ended on. */
  landsOn: (start: string) => string
}

const endings: Array<Ending> = [
  {
    name: 'Log out',
    end: async (page, _context, expectNoDialogWhileSettling) => {
      await page.getByRole('button', { name: 'Log out' }).click()
      await expectUncoveredSignInForm(page, expectNoDialogWhileSettling)
    },
    landsOn: () => '/',
  },
  {
    name: 'expiry, then a nav click',
    end: async (page, context, expectNoDialogWhileSettling) => {
      await context.clearCookies()
      await page.getByRole('link', { name: 'Connected applications' }).click()
      await expectUncoveredSignInForm(page, expectNoDialogWhileSettling)
    },
    landsOn: () => '/settings/connections',
  },
  {
    name: 'expiry, then a refetch on focus',
    end: async (page, context, expectNoDialogWhileSettling) => {
      await context.clearCookies()
      await refocusTab(page)
      // The page is still the one the user was on: the dialog belongs here.
      await page.getByRole('button', { name: 'Log in again' }).click()
      await expectUncoveredSignInForm(page, expectNoDialogWhileSettling)
    },
    landsOn: (start) => start,
  },
  {
    name: 'expiry, then a reload',
    end: async (page, context, expectNoDialogWhileSettling) => {
      await context.clearCookies()
      await page.reload()
      await expectUncoveredSignInForm(page, expectNoDialogWhileSettling)
    },
    landsOn: (start) => start,
  },
]

test.describe('one sign-in is enough after a session ends', () => {
  for (const start of ['/', `/whiteboard/${IDS.whiteboard}`]) {
    for (const ending of endings) {
      test(`on ${start}: ${ending.name}`, async ({ page, context }) => {
        const expectNoDialogWhileSettling = watchServerCalls(page)
        await signIn(page, E2E_USER, {
          loginPath: `/login?redirect=${encodeURIComponent(start)}`,
        })
        await expectSignedInAt(page, start, expectNoDialogWhileSettling)

        await ending.end(page, context, expectNoDialogWhileSettling)
        await submitSignInForm(page)

        await expectSignedInAt(
          page,
          ending.landsOn(start),
          expectNoDialogWhileSettling,
        )
      })
    }
  }

  test('a stale /login?redirect=%2Flogin link lands on /', async ({ page }) => {
    const expectNoDialogWhileSettling = watchServerCalls(page)
    await signIn(page, E2E_USER, { loginPath: '/login?redirect=%2Flogin' })
    await expectSignedInAt(page, '/', expectNoDialogWhileSettling)
  })
})
