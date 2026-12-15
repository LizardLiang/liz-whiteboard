// playwright.prod.config.ts
// Playwright config for specs that need the single-process PRODUCTION build
// (server.prod.ts), where Socket.IO is attached. Under the dev Vite process the
// `io` instance is null, so live pushes never fire there.
//
// The server is started by the caller, on the port in E2E_BASE_URL (no
// webServer block, so a long-running prod server is reused as is):
//   bun run build
//   PORT=4300 bun run dotenv -e .env.local -- bun run server.prod.ts
//   E2E_BASE_URL=http://localhost:4300 bun run test:e2e:prod
import { defineConfig, devices } from '@playwright/test'
import { BASE_URL, STORAGE_STATE } from './e2e/fixtures'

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
})
