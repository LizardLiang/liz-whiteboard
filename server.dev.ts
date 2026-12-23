/**
 * Standalone Socket.IO dev server.
 *
 * Run alongside `bun run dev` (Vite) so Socket.IO is available in development.
 * Vite proxies /socket.io/* to this process (see vite.config.ts server.proxy).
 *
 * Usage: bun run dev:server
 */
import { createServer } from 'node:http'
import { startSanitizeStoredAssets } from './src/lib/canvas-asset/sanitize-stored'
import { initializeSocketIO } from './src/routes/api/collaboration'
import { socketIoDevPort } from './src/lib/dev-ports'
import {
  assertDeploymentOriginsOrExit,
  devExposureWarnings,
} from './src/lib/net/origins'
import { assertMcpClientSecretOrExit } from './src/lib/oauth/client-secret'

const PORT = socketIoDevPort(process.env)

const httpServer = createServer((_req, res) => {
  // Health check — Vite proxy only forwards /socket.io/* traffic here.
  res.writeHead(200)
  res.end('socket-io-dev ok')
})

assertDeploymentOriginsOrExit('socket-io-dev')
assertMcpClientSecretOrExit('socket-io-dev')
for (const warning of devExposureWarnings({})) {
  console.warn(`[socket-io-dev] WARNING: ${warning}`)
}

// A listen failure (EADDRINUSE: another app holds the port) is fatal. Without
// this handler the uncaughtException backstop below swallows it and the
// process stays alive with no socket server, so the dev or e2e stack looks
// healthy while every socket call hangs.
httpServer.on('error', (error) => {
  console.error(`[socket-io-dev] Cannot listen on port ${PORT}:`, error)
  process.exit(1)
})

initializeSocketIO(httpServer)

httpServer.listen(PORT, '0.0.0.0', () => {
  // Backstop only, installed once the server is up so a failed boot still
  // exits: a stray rejection from a socket handler must not kill the dev
  // socket server.
  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled rejection:', reason)
  })
  process.on('uncaughtException', (error) => {
    console.error('Uncaught exception:', error)
  })
  console.log(`[socket-io-dev] Socket.IO listening on port ${PORT}`)
  startSanitizeStoredAssets()
})
