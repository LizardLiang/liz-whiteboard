// playwright.prod.config.ts
// Playwright config for specs that need the single-process PRODUCTION build
// (server.prod.ts), where Socket.IO is attached. Under the dev Vite process the
// `io` instance is null, so live pushes never fire there.
//
// The server is started here on the port of E2E_BASE_URL (default 3000), and a
// server already listening there is reused as is. A production server signs in
// only the addresses it lists, so APP_BASE_URL is the origin the specs open.
// To start it yourself:
//   bun run build
//   PORT=4710 APP_BASE_URL=http://localhost:4710 bun run dotenv -e .env.local -- bun run server.prod.ts
//   E2E_BASE_URL=http://localhost:4710 bun run test:e2e:prod
import { defineConfig, devices } from '@playwright/test'
import { BASE_URL, STORAGE_STATE } from './e2e/fixtures'

const BASE_PORT = new URL(BASE_URL).port || '80'

export default defineConfig({
  testDir: './e2e',
  testMatch: 'issue-realtime-prod.spec.ts',
  globalSetup: './e2e/global-setup.ts',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: BASE_URL,
    storageState: STORAGE_STATE,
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
    command:
      'bun run build && bun run dotenv -e .env.local -- bun run server.prod.ts',
    url: BASE_URL,
    env: { PORT: BASE_PORT, APP_BASE_URL: BASE_URL },
    reuseExistingServer: true,
    timeout: 300_000,
  },
})
