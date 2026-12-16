// e2e/global-setup-https.ts
// Global setup for the https session-cookie suite: seeds the e2e and viewer
// users (by shelling out to Bun, as e2e/global-setup.ts does) and starts the TLS
// front in front of the app. The returned function stops the front.
import { execFileSync } from 'node:child_process'
import { opensslAvailable, startHttpsFront } from './https-front'
import { HTTPS_APP_PORT, HTTPS_TLS_PORT } from './fixtures-https'
import type { FullConfig } from '@playwright/test'

export default async function globalSetupHttps(_config: FullConfig) {
  execFileSync('bun', ['run', 'e2e/seed.ts'], { stdio: 'inherit' })
  execFileSync('bun', ['run', 'e2e/seed-issue-viewer.ts'], { stdio: 'inherit' })

  // A TLS terminator started by the caller (for example `caddy reverse-proxy`)
  // listens on the TLS port already.
  if (process.env.E2E_HTTPS_EXTERNAL_FRONT) return

  if (!opensslAvailable()) {
    // A security suite that skips and exits 0 proves nothing.
    if (process.env.E2E_HTTPS_ALLOW_SKIP === '1') {
      process.env.E2E_HTTPS_FRONT = 'missing'
      return
    }
    throw new Error(
      'openssl is not on PATH, so the TLS front has no certificate. Install openssl, ' +
        'or set E2E_HTTPS_ALLOW_SKIP=1 to skip the https tests.',
    )
  }
  const stop = await startHttpsFront(
    Number(HTTPS_TLS_PORT),
    Number(HTTPS_APP_PORT),
  )
  return stop
}
