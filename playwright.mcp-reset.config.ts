// playwright.mcp-reset.config.ts
// The production app server and the real liz-whiteboard-mcp binary on one
// database (e2e/password-reset-ends-mcp.spec.ts). Build the binary first:
//   (in liz-whiteboard-mcp) go build -o <path> ./cmd/mcp
//   MCP_BINARY=<path> bunx playwright test --config=playwright.mcp-reset.config.ts
// E2E_APP_DIR serves the app from another checkout, E2E_OLD_SIDE=app|mcp says
// that one side is from before token versions.
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig, devices } from '@playwright/test'

const MCP_BINARY = process.env.MCP_BINARY
if (!MCP_BINARY) throw new Error('Set MCP_BINARY to a built liz-whiteboard-mcp')

const APP_URL = 'http://localhost:4810'
const MCP_PORT = 4811
const SECRET = 'e2e-mcp-reset-secret-0123456789abcdef'

// Loaded again in each worker, so the path is fixed for the run.
process.env.E2E_DB_PATH ??= join(
  tmpdir(),
  `liz-mcp-reset-${Date.now()}`,
  'app.db',
)
const DB_PATH = process.env.E2E_DB_PATH
mkdirSync(join(DB_PATH, '..'), { recursive: true })

const shared = {
  DATABASE_URL: `file:${DB_PATH.replaceAll('\\', '/')}`,
  OAUTH_ISSUER: APP_URL,
  MCP_RESOURCE_URI: `http://localhost:${MCP_PORT}/mcp`,
  COLLAB_RESOURCE_URI: APP_URL,
  MCP_CLIENT_SECRET: SECRET,
}

export default defineConfig({
  testDir: './e2e',
  testMatch: 'password-reset-ends-mcp.spec.ts',
  timeout: 120_000,
  expect: { timeout: 10_000 },
  workers: 1,
  reporter: [['list']],
  use: {
    ...devices['Desktop Chrome'],
    baseURL: APP_URL,
    viewport: { width: 1600, height: 1000 },
    locale: 'en-US',
  },
  webServer: [
    {
      command: 'bun run server.prod.ts',
      cwd: process.env.E2E_APP_DIR ?? '.',
      url: APP_URL,
      env: {
        ...shared,
        PORT: '4810',
        HOST: '127.0.0.1',
        APP_BASE_URL: APP_URL,
        CLIENT_URL: APP_URL,
      },
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: `"${MCP_BINARY}"`,
      url: `http://localhost:${MCP_PORT}/.well-known/oauth-protected-resource`,
      env: {
        ...shared,
        MCP_LISTEN_ADDR: `127.0.0.1:${MCP_PORT}`,
        LIZ_SOCKET_URL: 'ws://localhost:4810',
        COLLAB_TOKEN_URL: `${APP_URL}/api/collab-token`,
        LIZ_CANVAS_BOARD_API_URL: `${APP_URL}/api/canvas-boards`,
      },
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
})
