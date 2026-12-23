/**
 * Custom production server for liz-whiteboard.
 * Wraps the Nitro middleware with a Node.js HTTP server
 * and attaches Socket.IO for real-time collaboration.
 *
 * Static assets from .output/public/ are served directly
 * before hitting the Nitro SSR handler, so they bypass auth.
 *
 * Usage: bun run server.prod.ts
 */
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-expect-error — Nitro build output has no type declarations
import { middleware } from './.output/server/index.mjs'
import { initializeSocketIO } from './src/routes/api/collaboration'
import { quietWhenCallerLeaves } from './src/lib/client-gone'
import { startSanitizeStoredAssets } from './src/lib/canvas-asset/sanitize-stored'
import { serveStatic } from './src/lib/serve-static'
import { stampPeerIp } from './src/lib/net/proxy'
import {
  bodyLimitForPath,
  buildSecurityHeaders,
  checkBodyLimit,
  generateCspNonce,
  maxBodyBytes,
  stampCspNonce,
} from './src/lib/security-headers'
import { decodeRequestPath } from './src/lib/request-path'
import { assertDeploymentOriginsOrExit } from './src/lib/net/origins'
import { assertOAuthKeysOrExit } from './src/lib/oauth/boot-check'

const port = Number(process.env.PORT) || 3000
const host = process.env.HOST || '0.0.0.0'
// import.meta.dir is a Bun-only ImportMeta extension (no ambient types
// installed for it — see e2e/bun-sqlite.d.ts for why bun-types isn't
// pulled in globally). import.meta.url + fileURLToPath is the portable,
// standard-ESM equivalent Bun also supports.
const scriptDir = dirname(fileURLToPath(import.meta.url))
const publicDir = join(scriptDir, '.output', 'public')

const bodyLimit = maxBodyBytes()

const server = createServer(async (req, res) => {
  try {
    // Stamp the TCP peer address, overwriting anything the client sent, so a
    // Request that does not carry the socket still knows its peer
    // (src/lib/net/proxy.ts requestPeer).
    stampPeerIp(req)

    // Security headers on every response (static and SSR, errors included).
    // The CSP nonce is fresh per request and handed to the SSR handler in a
    // request header (overwriting any client value) so the router stamps it
    // on every inline script it streams.
    const nonce = generateCspNonce()
    stampCspNonce(req, nonce)
    for (const [name, value] of Object.entries(
      buildSecurityHeaders(process.env, nonce),
    )) {
      res.setHeader(name, value)
    }

    // A request line or Host header that does not parse is the client's
    // mistake: answer 400, never let it throw out of this callback.
    const pathname = decodeRequestPath(req.url, req.headers.host)
    if (pathname === null) {
      res.writeHead(400, { 'Content-Type': 'text/plain' })
      res.end('Bad Request')
      return
    }

    // A server-function address with no id makes the framework throw before any
    // middleware runs: a 500 and an error dump for anyone who asks.
    if (/^\/_serverFn\/(\/|$)/.test(pathname)) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('Not Found')
      return
    }

    // Bound the request body before anything reads it.
    const verdict = checkBodyLimit(
      req.method ?? 'GET',
      req.headers,
      bodyLimitForPath(pathname, bodyLimit),
    )
    if (verdict !== 'ok') {
      res.writeHead(verdict === 'too-large' ? 413 : 411, {
        'Content-Type': 'text/plain',
        Connection: 'close',
      })
      res.end(verdict === 'too-large' ? 'Payload Too Large' : 'Length Required')
      req.resume()
      return
    }

    // Try serving static files first (bypasses SSR auth)
    const served = await serveStatic(req, res, publicDir)
    if (!served) {
      await quietWhenCallerLeaves(res, () => middleware(req, res))
    }
  } catch (error) {
    console.error('[server] request failed', req.method, error)
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain' })
      res.end('Internal Server Error')
    } else {
      res.destroy()
    }
  }
})

// This file is the production server whatever NODE_ENV the launcher set: the
// rules for unlisted hosts and LAN origins read it. A deployment that lists no
// address, or lists one hostname as both http and https, does not start. The
// assignment runs after the static imports above, so no module may read
// NODE_ENV at load time: every rule reads it when a request arrives.
process.env.NODE_ENV = 'production'
assertDeploymentOriginsOrExit('server')
// A configured refresh or signing key that cannot be loaded stops the boot, so it is
// never found by the first /token request.
await assertOAuthKeysOrExit()

// Attach Socket.IO to the HTTP server (sets up namespaces, auth, etc.). A throw
// here is a failed boot: nothing below is installed yet, so the process dies
// with a non-zero exit code and the restart policy sees it.
initializeSocketIO(server)

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.syscall === 'listen') {
    console.error('[server] cannot listen', error)
    process.exit(1)
  }
  console.error('[server] server error', error)
})

server.listen(port, host, () => {
  // From here on a bug in one request must not stop every connected user's
  // server. Log it and keep serving; the request's own callback answers 500
  // above. Installed only once the server is up, so a failure while booting
  // is never swallowed into a process that exits 0.
  process.on('unhandledRejection', (reason) => {
    console.error('[server] unhandled rejection', reason)
  })
  process.on('uncaughtException', (error) => {
    console.error('[server] uncaught exception', error)
  })
  console.log(`Server listening on http://${host}:${port}`)
  startSanitizeStoredAssets()
})
