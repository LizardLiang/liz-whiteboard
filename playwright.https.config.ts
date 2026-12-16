// playwright.https.config.ts
// Playwright config for e2e/session-cookie-https.spec.ts: the session cookie
// rules on an https host, in real Chromium, with NO TRUST_PROXY.
//
// The production build (server.prod.ts) runs on HTTPS_APP_PORT with
// CLIENT_URL naming an https host (`localhost` behind the TLS front in
// e2e/https-front.ts) and a plain-http host (`127.0.0.1`, the LAN case). The
// front needs `openssl` on PATH to make its certificate. Run it with
// `bun run test:e2e:https`; a server already listening on the app port is
// reused, so a build of another commit can be tested by starting it there.
import { defineConfig, devices } from '@playwright/test'
import {
  HTTPS_APP_PORT,
  HTTPS_CLIENT_URL,
  PLAIN_BASE,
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
    viewport: { width: 1600, height: 1000 },
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1600, height: 1000 },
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
      TRUST_PROXY: '',
    },
    reuseExistingServer: true,
    timeout: 300_000,
  },
})
