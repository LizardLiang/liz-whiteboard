// e2e/session-cookie-https.spec.ts
// Real Chromium against the production build with NO TRUST_PROXY, behind a TLS
// front (e2e/https-front.ts). `localhost` is configured as an https host and
// `127.0.0.1` as a plain-http host, so the app must decide per host:
//   - an https host reads only `__Host-session_token`, on every request type
//     (R10-S1: a planted plain cookie must not be a login on a page load, a GET
//     server function, an attachment or /authorize, which carry no Origin);
//   - a plain-http host keeps working with `session_token`;
//   - two plain cookies on a plain host sign nobody in, are never cleared
//     (R10-S2), and the sign-in page says why;
//   - an address the deployment does not list is refused, and the sign-in and
//     register forms show the message (W2b: a thrown 403 Response never reached
//     the page).
// Run with `bun run test:e2e:https` (needs `openssl` on PATH for the TLS front).
import { expect, test } from '@playwright/test'
import { E2E_USER, E2E_VIEWER_USER } from './fixtures'
import { PLAIN_BASE, TLS_BASE, UNLISTED_BASE } from './fixtures-https'
import { signIn } from './helpers'
import type { Browser, BrowserContext } from '@playwright/test'

const REFUSED_MESSAGE = /isn't an allowed origin/
const CONFLICT_MESSAGE = /two session cookies/

const AUTHORIZE =
  '/authorize?response_type=code&client_id=mcp-claude' +
  `&redirect_uri=${encodeURIComponent('https://claude.ai/api/auth/oauth2/callback')}` +
  '&code_challenge=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG&code_challenge_method=S256&state=x'

async function sessionCookies(context: BrowserContext, base: string) {
  return (await context.cookies(base)).filter((c) =>
    c.name.endsWith('session_token'),
  )
}

/** Sign the viewer in over plain http and return the session token the app issued. */
async function viewerTokenOverHttp(browser: Browser): Promise<string> {
  const context = await browser.newContext()
  const page = await context.newPage()
  await signIn(page, E2E_VIEWER_USER, { base: PLAIN_BASE })
  await page.waitForURL((url) => url.pathname === '/')
  const [cookie] = await sessionCookies(context, PLAIN_BASE)
  await context.close()
  return cookie.value
}

test.use({ storageState: { cookies: [], origins: [] } })

test.describe('https host (localhost behind the TLS front, no TRUST_PROXY)', () => {
  test.skip(
    () => process.env.E2E_HTTPS_FRONT === 'missing',
    'openssl is not on PATH, so the TLS front has no certificate',
  )

  test('login sets only a __Host- cookie; it survives a reload and logout clears it', async ({
    page,
    context,
  }) => {
    await signIn(page, E2E_USER, { base: TLS_BASE })
    await page.waitForURL((url) => url.pathname === '/')
    await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible()

    const cookies = await sessionCookies(context, TLS_BASE)
    expect(cookies).toHaveLength(1)
    expect(cookies[0]).toMatchObject({
      name: '__Host-session_token',
      httpOnly: true,
      secure: true,
      path: '/',
      sameSite: 'Lax',
    })

    await page.reload()
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible()

    await page.getByRole('button', { name: 'Log out' }).click()
    await page.waitForURL((url) => url.pathname === '/login')
    expect(await sessionCookies(context, TLS_BASE)).toHaveLength(0)
  })

  test('R10-S1: a planted plain session_token is no login on a page load, /authorize or an attachment', async ({
    browser,
  }) => {
    const planted = await viewerTokenOverHttp(browser)

    const victim = await browser.newContext({ ignoreHTTPSErrors: true })
    await victim.addCookies([
      {
        name: 'session_token',
        value: planted,
        domain: 'localhost',
        path: '/',
        secure: false,
        httpOnly: false,
        sameSite: 'Lax',
      },
    ])

    // /authorize carries no Origin and does not settle cookies: the planted
    // cookie must not mint an OAuth code for the attacker's user.
    const authorize = await victim.request.get(`${TLS_BASE}${AUTHORIZE}`, {
      maxRedirects: 0,
    })
    expect(authorize.status()).toBe(302)
    const location = authorize.headers().location
    expect(new URL(location).pathname).toBe('/login')

    const attachment = await victim.request.get(
      `${TLS_BASE}/api/issue-attachments/00000000-0000-4000-8000-000000000000`,
      { maxRedirects: 0 },
    )
    expect(attachment.status()).toBe(401)

    // A page load (SSR + getCurrentUser) is anonymous: it lands on /login.
    const page = await victim.newPage()
    await page.goto(`${TLS_BASE}/`)
    await page.waitForURL((url) => url.pathname === '/login')
    await expect(page.getByRole('button', { name: 'Log out' })).toHaveCount(0)
    await victim.close()
  })

  test('a plain cookie beside a __Host- one is ignored and cleared', async ({
    browser,
  }) => {
    const planted = await viewerTokenOverHttp(browser)
    const context = await browser.newContext({ ignoreHTTPSErrors: true })
    const page = await context.newPage()
    await signIn(page, E2E_USER, { base: TLS_BASE })
    await page.waitForURL((url) => url.pathname === '/')
    await context.addCookies([
      {
        name: 'session_token',
        value: planted,
        domain: 'localhost',
        path: '/',
        secure: false,
        httpOnly: false,
        sameSite: 'Lax',
      },
    ])
    await page.goto(`${TLS_BASE}/`)
    await page.waitForLoadState('networkidle')
    // Still the e2e user, not the planted viewer, and the plain cookie is gone.
    await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible()
    await expect
      .poll(async () => (await sessionCookies(context, TLS_BASE)).length)
      .toBe(1)
    expect((await sessionCookies(context, TLS_BASE))[0].name).toBe(
      '__Host-session_token',
    )
    await context.close()
  })
})

test.describe('plain-http host (127.0.0.1) on the same deployment', () => {
  test('login still sets a plain, non-Secure session_token', async ({
    page,
    context,
  }) => {
    await signIn(page, E2E_USER, { base: PLAIN_BASE })
    await page.waitForURL((url) => url.pathname === '/')
    const cookies = await sessionCookies(context, PLAIN_BASE)
    expect(cookies).toHaveLength(1)
    expect(cookies[0]).toMatchObject({
      name: 'session_token',
      httpOnly: true,
      secure: false,
    })
    await page.reload()
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible()
  })

  test('R10-S2: two plain cookies are never cleared by a sibling-origin call, and the sign-in page says why', async ({
    browser,
  }) => {
    const planted = await viewerTokenOverHttp(browser)
    const context = await browser.newContext()
    const page = await context.newPage()
    const serverFnGets: Array<string> = []
    page.on('request', (request) => {
      if (request.method() === 'GET' && request.url().includes('/_serverFn/')) {
        serverFnGets.push(request.url())
      }
    })
    await signIn(page, E2E_USER, { base: PLAIN_BASE })
    await page.waitForURL((url) => url.pathname === '/')
    await page.waitForLoadState('networkidle')
    const [own] = await sessionCookies(context, PLAIN_BASE)
    expect(serverFnGets.length).toBeGreaterThan(0)

    // A sibling-planted cookie that a server-function call also carries, then
    // that call made the way a page on a sibling site makes it (foreign Origin).
    await context.addCookies([
      {
        name: 'session_token',
        value: planted,
        domain: '127.0.0.1',
        path: '/_serverFn',
        secure: false,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
    const replay = await context.request.get(serverFnGets[0], {
      headers: { origin: 'http://evil.parent.test' },
    })
    expect(replay.headers()['set-cookie']).toBeUndefined()
    const jar = await context.cookies()
    expect(jar.some((c) => c.value === own.value)).toBe(true)
    expect(jar.some((c) => c.value === planted)).toBe(true)

    // Both cookies on the sign-in page itself: it names the problem.
    await context.addCookies([
      {
        name: 'session_token',
        value: planted,
        domain: '127.0.0.1',
        path: '/login',
        secure: false,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ])
    await page.goto(`${PLAIN_BASE}/login`)
    await expect(page.getByRole('alert')).toContainText(CONFLICT_MESSAGE)
    await context.close()
  })
  test('W2b: a refused Origin shows its message on the sign-in form', async ({
    page,
    context,
  }) => {
    await signIn(page, E2E_USER, { base: UNLISTED_BASE })
    await expect(page.getByRole('alert')).toContainText(REFUSED_MESSAGE)
    expect(new URL(page.url()).pathname).toBe('/login')
    expect(await sessionCookies(context, UNLISTED_BASE)).toHaveLength(0)
  })

  test('W2b: a refused Origin shows its message on the register form', async ({
    page,
    context,
  }) => {
    await page.goto(`${UNLISTED_BASE}/register`)
    await page.waitForLoadState('networkidle')
    await page
      .getByRole('textbox', { name: 'Username' })
      .pressSequentially('e2e_refused')
    await page
      .getByRole('textbox', { name: 'Email' })
      .pressSequentially('e2e_refused@example.com')
    await page.getByLabel('Password').pressSequentially('Refused12345!')
    await page.getByRole('button', { name: 'Create account' }).click()
    await expect(page.getByRole('alert').first()).toContainText(REFUSED_MESSAGE)
    expect(new URL(page.url()).pathname).toBe('/register')
    expect(await sessionCookies(context, UNLISTED_BASE)).toHaveLength(0)
  })
})
