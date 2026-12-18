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
import { dirname, extname, join } from 'node:path'
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
// @ts-expect-error — Nitro build output has no type declarations
import { middleware } from './.output/server/index.mjs'
import { initializeSocketIO } from './src/routes/api/collaboration'
import { ensureDefaultCsp } from './src/lib/csp'
import { decodeRequestPath } from './src/lib/request-path'
import { assertDeploymentOriginsOrExit } from './src/lib/net/origins'
import { assertOAuthKeysOrExit } from './src/lib/oauth/boot-check'
import type { ServerResponse } from 'node:http'

const port = Number(process.env.PORT) || 3000
const host = process.env.HOST || '0.0.0.0'
// import.meta.dir is a Bun-only ImportMeta extension (no ambient types
// installed for it — see e2e/bun-sqlite.d.ts for why bun-types isn't
// pulled in globally). import.meta.url + fileURLToPath is the portable,
// standard-ESM equivalent Bun also supports.
const scriptDir = dirname(fileURLToPath(import.meta.url))
const publicDir = join(scriptDir, '.output', 'public')

const MIME_TYPES: Record<string, string> = {
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webp': 'image/webp',
  '.webm': 'video/webm',
  '.txt': 'text/plain',
  '.xml': 'application/xml',
  '.webmanifest': 'application/manifest+json',
}

async function serveStatic(
  pathname: string,
  res: ServerResponse,
): Promise<boolean> {
  // Prevent directory traversal
  if (pathname.includes('..')) return false

  const filePath = join(publicDir, pathname)
  try {
    const fileStat = await stat(filePath)
    if (!fileStat.isFile()) return false

    const ext = extname(filePath)
    const contentType = MIME_TYPES[ext] || 'application/octet-stream'
    const content = await readFile(filePath)

    // Immutable cache for hashed assets, short cache for others
    const cacheControl = pathname.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=3600'

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': content.length,
      'Cache-Control': cacheControl,
    })
    res.end(content)
    return true
  } catch {
    return false
  }
}

const server = createServer(async (req, res) => {
  try {
    // A request line or Host header that does not parse is the client's
    // mistake: answer 400, never let it throw out of this callback.
    const pathname = decodeRequestPath(req.url, req.headers.host)
    if (pathname === null) {
      res.writeHead(400, { 'Content-Type': 'text/plain' })
      res.end('Bad Request')
      return
    }
    // Try serving static files first (bypasses SSR auth)
    const served = await serveStatic(pathname, res)
    if (!served) {
      // routeRules never reach a redirect or an error page; see src/lib/csp.ts.
      ensureDefaultCsp(res)
      await middleware(req, res)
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
})
