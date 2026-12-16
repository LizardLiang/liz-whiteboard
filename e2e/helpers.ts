// e2e/helpers.ts
// Shared steps for specs that sign in through the real /login form.
import { expect } from '@playwright/test'
import type { BrowserContext, Page } from '@playwright/test'

/**
 * Sign in through the /login form and click Sign in. Returns once the click is
 * done: the caller waits for what it needs (the URL, the session cookie).
 *
 * @param options.base - Origin to sign in at; unset uses the config baseURL.
 * @param options.loginPath - Path of the login page, for example `/login?redirect=/x`.
 */
export async function signIn(
  page: Page,
  creds: { email: string; password: string },
  {
    base = '',
    loginPath = '/login',
  }: { base?: string; loginPath?: string } = {},
): Promise<void> {
  await page.goto(`${base}${loginPath}`)
  await page.waitForLoadState('networkidle')
  const email = page.getByRole('textbox', { name: 'Email' })
  const password = page.getByRole('textbox', { name: 'Password' })
  const button = page.getByRole('button', { name: 'Sign in' })
  // Type (not fill) so React's controlled onChange fires after hydration.
  await email.click()
  await email.pressSequentially(creds.email)
  await password.click()
  await password.pressSequentially(creds.password)
  await expect(button).toBeEnabled({ timeout: 10_000 })
  await button.click()
}

/**
 * Plant a plain `session_token` cookie the way a network attacker or a sibling
 * subdomain does: a cookie the server never set, with the Domain and Path the
 * planter chose. `value` is usually a session token the planter owns.
 */
export async function plantPlainCookie(
  context: BrowserContext,
  {
    value,
    domain,
    path = '/',
    httpOnly = false,
  }: { value: string; domain: string; path?: string; httpOnly?: boolean },
): Promise<void> {
  await context.addCookies([
    {
      name: 'session_token',
      value,
      domain,
      path,
      secure: false,
      httpOnly,
      sameSite: 'Lax',
    },
  ])
}

/** Hosts a browser under test may reach: this machine and the `.test` names the suites map to it. */
function isLocalTestHost(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname) ||
    hostname.endsWith('.test')
  )
}

/**
 * Abort every request the context makes to a host outside this machine, so a
 * redirect (an OAuth callback, for instance) can never leave for a real site.
 * Call it on every context of a spec that follows OAuth redirects or opens hand-made hosts.
 */
export async function blockExternalHosts(
  context: BrowserContext,
): Promise<void> {
  await context.route('**/*', (route) => {
    const { protocol, hostname } = new URL(route.request().url())
    const local =
      protocol === 'data:' ||
      protocol === 'blob:' ||
      protocol === 'about:' ||
      isLocalTestHost(hostname)
    return local ? route.fallback() : route.abort('blockedbyclient')
  })
}
