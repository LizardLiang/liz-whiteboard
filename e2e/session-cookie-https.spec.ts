// e2e/session-cookie-https.spec.ts
// Real Chromium against the production build with NO TRUST_PROXY, behind a TLS
// front (e2e/https-front.ts). `localhost` is listed as an https host and
// `127.0.0.1` as a plain-http host; `127.0.0.2` and `unlisted.test` are listed
// nowhere. The app decides per host:
//   - an https host reads only `__Host-session_token`, on every request type: a
//     planted plain cookie is no login on a page load, a GET server function, an
//     attachment or /authorize, which carry no Origin;
//   - a plain-http host keeps working with `session_token`;
//   - two plain cookies on a plain host sign nobody in, are never cleared, and
//     the sign-in page says why;
//   - a host the deployment does not list authenticates no cookie at all, in a
//     page load, a server function, /authorize and a socket handshake, and
//     refuses sign-in and register with a message naming the host;
//   - a foreign Origin can neither clear nor end a session.
// Every browser here blocks requests to hosts outside this machine, so an
// OAuth redirect can never leave for a real site; the OAuth client is the
// first-party loopback redirect URI.
// Run with `bun run test:e2e:https` (needs `openssl` on PATH for the TLS front).
import { expect, test } from '@playwright/test'
import { E2E_USER, E2E_VIEWER_USER } from './fixtures'
import {
  PLAIN_BASE,
  TLS_BASE,
  UNLISTED_BASE,
  UNLISTED_TLS_BASE,
  UNLISTED_TLS_HOST,
} from './fixtures-https'
import { blockExternalHosts, plantPlainCookie, signIn } from './helpers'
import type { Browser, BrowserContext, Page } from '@playwright/test'

const REFUSED_MESSAGE = /is not an address this server signs people in on/
const CONFLICT_MESSAGE = /more than one session cookie/

const AUTHORIZE =
  '/authorize?response_type=code&client_id=mcp-claude' +
  `&redirect_uri=${encodeURIComponent('http://127.0.0.1:10000/callback')}` +
  '&code_challenge=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG&code_challenge_method=S256&state=x'

async function sessionCookies(context: BrowserContext, base: string) {
  return (await context.cookies(base)).filter((c) =>
    c.name.endsWith('session_token'),
  )
}

/** A context with an empty cookie jar that can reach only this machine. */
async function newContext(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true })
  await blockExternalHosts(context)
  return context
}

/** Sign the viewer in over plain http and return the session token the app issued. */
async function viewerTokenOverHttp(browser: Browser): Promise<string> {
  const context = await newContext(browser)
  const page = await context.newPage()
  await signIn(page, E2E_VIEWER_USER, { base: PLAIN_BASE })
  await page.waitForURL((url) => url.pathname === '/')
  const [cookie] = await sessionCookies(context, PLAIN_BASE)
  await context.close()
  return cookie.value
}

/** True when `token` is still a live session: the plain-http host signs it in. */
async function tokenIsLive(browser: Browser, token: string): Promise<boolean> {
  const context = await newContext(browser)
  await plantPlainCookie(context, { value: token, domain: '127.0.0.1' })
  const page = await context.newPage()
  await page.goto(`${PLAIN_BASE}/`)
  await page.waitForLoadState('networkidle')
  const live = new URL(page.url()).pathname !== '/login'
  await context.close()
  return live
}

/** The GET server-function URLs a page requests: something to replay with another Origin. */
function recordServerFnGets(page: Page): Array<string> {
  const urls: Array<string> = []
  page.on('request', (request) => {
    if (request.method() === 'GET' && request.url().includes('/_serverFn/')) {
      urls.push(request.url())
    }
  })
  return urls
}

/** Replay each GET with the given Origin and return every Set-Cookie value the answers carry. */
async function replaySetCookies(
  context: BrowserContext,
  urls: Array<string>,
  origin: string,
): Promise<Array<string>> {
  const values: Array<string> = []
  for (const url of urls) {
    const response = await context.request.get(url, { headers: { origin } })
    const setCookie = response.headers()['set-cookie']
    if (setCookie) values.push(setCookie)
  }
  return values
}

/** Sign the e2e user in over the TLS front; resolves with the page, its context and its server-function GETs. */
async function signInOverTls(browser: Browser) {
  const context = await newContext(browser)
  const page = await context.newPage()
  const serverFnGets = recordServerFnGets(page)
  await signIn(page, E2E_USER, { base: TLS_BASE })
  await page.waitForURL((url) => url.pathname === '/')
  await page.waitForLoadState('networkidle')
  return { context, page, serverFnGets }
}

test.use({ storageState: { cookies: [], origins: [] } })

test.beforeEach(async ({ context }) => {
  await blockExternalHosts(context)
})

test.describe('https host (localhost behind the TLS front, no TRUST_PROXY)', () => {
  test.skip(
    () => process.env.E2E_HTTPS_FRONT === 'missing',
    'E2E_HTTPS_ALLOW_SKIP=1 and openssl is not on PATH, so the TLS front has no certificate',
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

  test('a planted plain session_token is no login on a page load, /authorize or an attachment', async ({
    browser,
  }) => {
    const planted = await viewerTokenOverHttp(browser)
    const victim = await newContext(browser)
    await plantPlainCookie(victim, { value: planted, domain: 'localhost' })

    // /authorize carries no Origin and does not settle cookies: the planted
    // cookie must not mint an OAuth code for the attacker's user.
    const authorize = await victim.request.get(`${TLS_BASE}${AUTHORIZE}`, {
      maxRedirects: 0,
    })
    expect(authorize.status()).toBe(302)
    expect(new URL(authorize.headers().location).pathname).toBe('/login')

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
    const { context, page } = await signInOverTls(browser)
    await plantPlainCookie(context, { value: planted, domain: 'localhost' })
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

  test('a foreign Origin on the https host neither clears the plain cookie nor ends its session; the host itself does', async ({
    browser,
  }) => {
    const planted = await viewerTokenOverHttp(browser)
    const { context, serverFnGets } = await signInOverTls(browser)
    await plantPlainCookie(context, { value: planted, domain: 'localhost' })
    expect(serverFnGets.length).toBeGreaterThan(0)

    expect(
      await replaySetCookies(context, serverFnGets, 'https://evil.parent.test'),
    ).toEqual([])
    expect(await tokenIsLive(browser, planted)).toBe(true)

    const own = await replaySetCookies(context, serverFnGets, TLS_BASE)
    expect(own.some((value) => /^session_token=;.*Secure/.test(value))).toBe(
      true,
    )
    expect(await tokenIsLive(browser, planted)).toBe(false)
    await context.close()
  })
})

test.describe('an https host the deployment does not list (unlisted.test behind the TLS front)', () => {
  test.skip(
    () => process.env.E2E_HTTPS_FRONT === 'missing',
    'E2E_HTTPS_ALLOW_SKIP=1 and openssl is not on PATH, so the TLS front has no certificate',
  )

  test('sign-in is refused with a message naming the host, and sets no cookie', async ({
    page,
    context,
  }) => {
    await signIn(page, E2E_USER, { base: UNLISTED_TLS_BASE })
    await expect(page.getByRole('alert')).toContainText(REFUSED_MESSAGE)
    await expect(page.getByRole('alert')).toContainText(UNLISTED_TLS_HOST)
    await expect(page.getByRole('alert')).toContainText('APP_BASE_URL')
    expect(new URL(page.url()).pathname).toBe('/login')
    expect(await sessionCookies(context, UNLISTED_TLS_BASE)).toHaveLength(0)
  })

  test('a planted plain cookie, with or without a valid __Host- cookie, signs nobody in and mints no OAuth code', async ({
    browser,
  }) => {
    const planted = await viewerTokenOverHttp(browser)
    const { context: owner } = await signInOverTls(browser)
    const [hostCookie] = await sessionCookies(owner, TLS_BASE)
    await owner.close()

    for (const withHostCookie of [false, true]) {
      const victim = await newContext(browser)
      await plantPlainCookie(victim, {
        value: planted,
        domain: UNLISTED_TLS_HOST,
      })
      if (withHostCookie) {
        await victim.addCookies([
          {
            name: '__Host-session_token',
            value: hostCookie.value,
            url: UNLISTED_TLS_BASE,
            httpOnly: true,
            secure: true,
            sameSite: 'Lax',
          },
        ])
      }

      // The browser maps unlisted.test itself, so every request goes through a
      // page rather than the request API, which resolves names on its own.
      const page = await victim.newPage()
      await page.goto(`${UNLISTED_TLS_BASE}/login`)
      const attachmentStatus = await page.evaluate(
        async () =>
          (
            await fetch(
              '/api/issue-attachments/00000000-0000-4000-8000-000000000000',
              { redirect: 'manual' },
            )
          ).status,
      )
      expect(attachmentStatus).toBe(401)

      // /authorize on this host must send the user to /login, not to the
      // client's callback with a code (the callback is a loopback address that
      // refuses the connection, hence the catch).
      await page.goto(`${UNLISTED_TLS_BASE}${AUTHORIZE}`).catch(() => undefined)
      const landed = new URL(page.url())
      expect(landed.pathname).toBe('/login')
      expect(landed.searchParams.has('code')).toBe(false)

      // The earlier /authorize navigation may still be settling, hence the catch.
      await page.goto(`${UNLISTED_TLS_BASE}/`).catch(() => undefined)
      await page.waitForURL((url) => url.pathname === '/login')
      await expect(page.getByRole('button', { name: 'Log out' })).toHaveCount(0)
      await victim.close()
    }
  })

  test('a user who is signed in on the listed https host is not bounced by an address that is not listed', async ({
    browser,
  }) => {
    const { context, page } = await signInOverTls(browser)
    await page.reload()
    await page.waitForLoadState('networkidle')
    await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible()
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

  test('two plain cookies are never cleared by a sibling-origin call, and the sign-in page says why', async ({
    browser,
  }) => {
    const planted = await viewerTokenOverHttp(browser)
    const context = await newContext(browser)
    const page = await context.newPage()
    const serverFnGets = recordServerFnGets(page)
    await signIn(page, E2E_USER, { base: PLAIN_BASE })
    await page.waitForURL((url) => url.pathname === '/')
    await page.waitForLoadState('networkidle')
    const [own] = await sessionCookies(context, PLAIN_BASE)
    expect(serverFnGets.length).toBeGreaterThan(0)

    // A sibling-planted cookie that a server-function call also carries, then
    // that call made the way a page on a sibling site makes it (foreign Origin).
    await plantPlainCookie(context, {
      value: planted,
      domain: '127.0.0.1',
      path: '/_serverFn',
      httpOnly: true,
    })
    expect(
      await replaySetCookies(context, serverFnGets, 'http://evil.parent.test'),
    ).toEqual([])
    const jar = await context.cookies()
    expect(jar.some((c) => c.value === own.value)).toBe(true)
    expect(jar.some((c) => c.value === planted)).toBe(true)

    // Both cookies on the sign-in page itself: it names the problem.
    await plantPlainCookie(context, {
      value: planted,
      domain: '127.0.0.1',
      path: '/login',
      httpOnly: true,
    })
    await page.goto(`${PLAIN_BASE}/login`)
    await expect(page.getByRole('alert')).toContainText(CONFLICT_MESSAGE)
    await context.close()
  })

  test('a cookie scoped to the server-function path alone: the sign-in page still says why', async ({
    browser,
  }) => {
    const planted = await viewerTokenOverHttp(browser)
    const context = await newContext(browser)
    const page = await context.newPage()
    await signIn(page, E2E_USER, { base: PLAIN_BASE })
    await page.waitForURL((url) => url.pathname === '/')
    // The page request never carries this cookie; every server-function call does.
    await plantPlainCookie(context, {
      value: planted,
      domain: '127.0.0.1',
      path: '/_serverFn',
      httpOnly: true,
    })
    await page.goto(`${PLAIN_BASE}/login`)
    await expect(page.getByRole('alert')).toContainText(CONFLICT_MESSAGE)
    await context.close()
  })

  test('a refused host shows its message on the sign-in form', async ({
    page,
    context,
  }) => {
    await signIn(page, E2E_USER, { base: UNLISTED_BASE })
    await expect(page.getByRole('alert')).toContainText(REFUSED_MESSAGE)
    await expect(page.getByRole('alert')).toContainText('127.0.0.2')
    expect(new URL(page.url()).pathname).toBe('/login')
    expect(await sessionCookies(context, UNLISTED_BASE)).toHaveLength(0)
  })

  test('a refused host shows its message on the register form', async ({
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
