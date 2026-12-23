import { defineConfig } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import { nitro } from 'nitro/vite'
import viteReact from '@vitejs/plugin-react'
import viteTsConfigPaths from 'vite-tsconfig-paths'
import tailwindcss from '@tailwindcss/vite'
import { version } from './package.json'
import { readDevEnv } from './src/lib/dev-env'
import { socketIoDevPort } from './src/lib/dev-ports'
import { DOWNLOAD_CSP } from './src/lib/issue-attachments/validate'
import {
  assertDeploymentOriginsOrExit,
  devExposureWarnings,
} from './src/lib/net/origins'
import { stampPeerIp } from './src/lib/net/proxy'
import { assertMcpClientSecretOrExit } from './src/lib/oauth/client-secret'
import type { Plugin } from 'vite'

/**
 * Vite plugin that attaches Socket.IO to the dev server's HTTP server.
 *
 * Nitro (used by TanStack Start) runs server code in a Node.js Worker thread
 * via the `node-worker` env-runner, so the Worker's module scope is isolated
 * from the main thread. The Vite `ssr` environment no longer exists (replaced
 * by Nitro's `FetchableDevEnvironment`), and globalThis is not shared across
 * thread boundaries.
 *
 * The only clean way to call `initializeSocketIO(httpServer)` from the main
 * thread is to bundle `collaboration.ts` with esbuild (which resolves `@/`
 * tsconfig path aliases) and import the resulting plain-ESM bundle directly.
 * npm packages are kept external so the installed versions are used at runtime.
 */
function socketIOPlugin(): Plugin {
  return {
    name: 'socket-io',
    configureServer(viteDevServer) {
      // A hostname listed as both http and https fails the dev server too, not
      // only server.dev.ts.
      assertDeploymentOriginsOrExit('vite')
      assertMcpClientSecretOrExit('vite')
      const { host, allowedHosts } = viteDevServer.config.server
      for (const warning of devExposureWarnings({ host, allowedHosts })) {
        console.warn(`[vite] WARNING: ${warning}`)
      }
      return async () => {
        const { httpServer } = viteDevServer

        if (!httpServer) {
          console.warn(
            '[socket-io] httpServer is not available (middleware mode?). Socket.IO not initialized.',
          )
          return
        }

        // Socket.IO in dev is handled by the standalone server.dev.ts process.
        // Vite proxies /socket.io/* to it (see server.proxy config below).
        console.log(
          '[socket-io] Dev mode: Socket.IO runs via server.dev.ts (proxied from Vite).',
        )
      }
    },
  }
}

/**
 * Workaround for TanStack Start 1.133.x + Vite 7.x bug:
 * `loadVirtualModule.js` imports `tanstack-start-injected-head-scripts:v`
 * on the client side, but the resolver only applies to server environments.
 * This stub resolves it on the client so hydration isn't blocked.
 */
function tanstackStartClientVirtualModules(): Plugin {
  const virtualModules: Record<string, string> = {
    'tanstack-start-injected-head-scripts:v':
      'export const injectedHeadScripts = undefined;',
    'tanstack-start-manifest:v': 'export default {};',
    '#tanstack-start-server-fn-manifest': 'export default {};',
  }
  const resolvedPrefix = '\0tanstack-client-virtual:'

  return {
    name: 'tanstack-start-client-virtual-modules',
    applyToEnvironment: (env) => env.config.consumer === 'client',
    resolveId: {
      filter: {
        id: /^(tanstack-start-(injected-head-scripts|manifest):v|#tanstack-start-server-fn-manifest)$/,
      },
      handler(id) {
        if (id in virtualModules) return resolvedPrefix + id
        return null
      },
    },
    load: {
      filter: { id: /^\0tanstack-client-virtual:/ },
      handler(id) {
        const originalId = id.slice(resolvedPrefix.length)
        return virtualModules[originalId] || null
      },
    },
  }
}

// Bun does not pass .env.local to a child of `bun run`. server.dev.ts gets it from
// `dotenv -e .env.local`, so read that one file here (not `loadEnv`, which also
// reads .env and .env.[mode]).
const SOCKET_IO_DEV_PORT = socketIoDevPort(
  readDevEnv('.env.local', process.env, { tag: 'vite' }),
)

/**
 * Dev counterpart of the peer stamp in server.prod.ts: records the TCP peer
 * address (overwriting any client value) so a request built in Nitro's worker
 * still knows its peer.
 */
function peerIpPlugin(): Plugin {
  return {
    name: 'peer-ip-header',
    // Nitro's dev middleware answers the request without calling next(), so a
    // plugin that registers after it never runs. 'pre' registers this first.
    enforce: 'pre',
    configureServer(viteDevServer) {
      viteDevServer.middlewares.use((req, _res, next) => {
        stampPeerIp(req)
        next()
      })
    },
  }
}

const config = defineConfig({
  ...(process.env.VITE_CACHE_DIR
    ? { cacheDir: process.env.VITE_CACHE_DIR }
    : {}),
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  server: {
    // E2E_FREEZE_SOURCE is set by playwright.config.ts for the per-worker dev
    // stacks. A source edit during a run (a developer, or another agent in the
    // same working tree) otherwise makes every worker's Vite server HMR-update
    // or fully reload the open page mid-test.
    // Only the watcher is off: `hmr: false` too makes the page remount once
    // after hydration, which swallows the first click on the navigator drawer.
    ...(process.env.E2E_FREEZE_SOURCE ? { watch: null } : {}),
    proxy: {
      '/socket.io': {
        target: `http://localhost:${SOCKET_IO_DEV_PORT}`,
        ws: true,
        changeOrigin: true,
      },
    },
  },
  plugins: [
    // this is the plugin that enables path aliases
    viteTsConfigPaths({
      projects: ['./tsconfig.json'],
    }),
    tailwindcss(),
    tanstackStartClientVirtualModules(),
    tanstackStart({
      router: {
        routeFileIgnorePattern:
          '\\.(test|spec)\\.(ts|tsx)$|^(auth|collaboration|columns|folders|permissions|projects|whiteboards)\\.ts$',
      },
    }),
    nitro({
      preset: 'node_middleware',
      routeRules: {
        // An attachment download keeps its own, stricter policy (DOWNLOAD_SECURITY_HEADERS).
        // Every other response gets the policy server.prod.ts sets.
        '/api/issue-attachments/**': {
          headers: { 'Content-Security-Policy': DOWNLOAD_CSP },
        },
      },
      // OAuth AS: serve /.well-known/* endpoints via Nitro before TanStack
      // Start handles requests. TanStack Router file scanner excludes dotfiles
      // so these paths cannot be TanStack Router routes.
      handlers: [
        {
          route: '/.well-known/oauth-authorization-server',
          handler: './src/lib/oauth/handlers/as-metadata',
        },
        {
          route: '/.well-known/jwks.json',
          handler: './src/lib/oauth/handlers/jwks',
        },
      ],
    }),
    viteReact(),
    socketIOPlugin(),
    peerIpPlugin(),
  ],
})

export default config
