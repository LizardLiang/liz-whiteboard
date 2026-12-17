// playwright.https.config.ts
// Playwright config for e2e/session-cookie-https.spec.ts: the session cookie
// rules on https, plain-http and unlisted hosts, in real Chromium, with NO
// TRUSTED_PROXY_IPS.
//
// The production build (server.prod.ts) runs on HTTPS_APP_PORT with
// CLIENT_URL naming an https host (`localhost` behind the TLS front in
// e2e/https-front.ts) and a plain-http host (`127.0.0.1`, the LAN case). The
// front needs `openssl` on PATH to make its certificate; without it the run
// fails unless E2E_HTTPS_ALLOW_SKIP=1. `unlisted.test` is mapped to 127.0.0.1
// in the browser and is listed nowhere. Environment variables are documented in
// e2e/fixtures-https.ts. Run with `bun run test:e2e:https`; a server already
// listening on the app port is reused, so a build of another commit can be
// tested by starting it there.
//
// The spec signs in per test (no storageState): each test needs its own cookie
// jar on a particular host, and the first thing it checks is how login behaves.
import { defineConfig, devices } from '@playwright/test'
import {
  HTTPS_APP_PORT,
  HTTPS_CLIENT_URL,
  PLAIN_BASE,
  SIBLING_PARENT,
  UNLISTED_TLS_HOST,
} from './e2e/fixtures-https'

export default defineConfig({
  testDir: './e2e',
  testMatch: 'session-cookie-https.spec.ts',
  globalSetup: './e2e/global-setup-https.ts',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    ignoreHTTPSErrors: true,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1600, height: 1000 },
        launchOptions: {
          args: [
            `--host-resolver-rules=MAP ${UNLISTED_TLS_HOST} 127.0.0.1, MAP *.${SIBLING_PARENT} 127.0.0.1`,
          ],
        },
      },
    },
  ],
  webServer: {
    command: 'bun run build && bun run server.prod.ts',
    url: PLAIN_BASE,
    env: {
      NODE_ENV: 'production',
      PORT: HTTPS_APP_PORT,
      CLIENT_URL: HTTPS_CLIENT_URL,
      // A value inherited from the shell must not list another host.
      APP_BASE_URL: '',
      // An http issuer keeps /authorize from redirecting to an https issuer
      // (which the plain-http hosts of this suite cannot reach).
      OAUTH_ISSUER: 'http://localhost:3000',
      TRUSTED_PROXY_IPS: '',
      // The suite lists http://app.parent.test, a plain-http DNS name, to show what
      // a sibling can do there; production refuses that without the opt-in.
      ALLOW_INSECURE_HTTP_HOSTNAMES: '1',
    },
    reuseExistingServer: true,
    timeout: 300_000,
  },
})
