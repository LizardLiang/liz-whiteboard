// src/lib/auth/origin-guard.ts
// Origin check for the POSTs that set or clear the session cookie (register,
// login, logout).
//
// A browser sends `Origin` on every POST and page script cannot change it, so
// a foreign Origin is a page on another site driving the user's browser: it is
// refused with 403. The allowlist is the one the sockets use (`isOriginAllowed`):
// CLIENT_URL and APP_BASE_URL, the request's own Host, and localhost/LAN
// addresses outside production.
//
// A request with NO Origin is let through. Only a non-browser client (curl,
// a script, an API client) omits it, and such a client chooses its own headers
// anyway, so refusing it would break API use and protect nothing; it matches
// the socket handshake, which also allows a missing Origin.

import { isOriginAllowed } from '@/lib/net/origins'
import { ORIGIN_REFUSED_BODY } from '@/lib/auth/errors'

/** Origins already logged, so a retrying user fills the log once, not per click. */
const warned = new Set<string>()
const WARNED_CAP = 100

function warnRefused(origin: string, host: string | null): void {
  if (warned.has(origin) || warned.size >= WARNED_CAP) return
  warned.add(origin)
  console.warn(
    `[auth] Refused Origin ${origin} (Host ${host ?? 'none'}). If this is the address users open, ` +
      'set PUBLIC_ORIGIN (docker stack) or CLIENT_URL / APP_BASE_URL to it; ' +
      'behind a proxy it must forward the browser Host (nginx: proxy_set_header Host $http_host).',
  )
}

/** Throws a 403 Response when the request carries a foreign Origin. */
export function assertAllowedOrigin(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const origin = request.headers.get('origin')
  const host = request.headers.get('host')
  if (isOriginAllowed(origin ?? undefined, host ?? undefined, env)) return
  warnRefused((origin ?? '').slice(0, 200), host)
  throw new Response(ORIGIN_REFUSED_BODY, { status: 403 })
}
