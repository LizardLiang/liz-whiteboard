// e2e/helpers.ts
// Shared steps for specs that sign in through the real /login form.
import { expect } from '@playwright/test'
import type { Page } from '@playwright/test'

/**
 * Sign in through the /login form and click Sign in. Returns once the click is
 * done: the caller waits for what it needs (the URL, the session cookie).
 *
 * @param base - Origin to sign in at; empty uses the config baseURL.
 * @param loginPath - Path of the login page, for example `/login?redirect=/x`.
 */
export async function signIn(
  page: Page,
  creds: { email: string; password: string },
  base = '',
  loginPath = '/login',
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
