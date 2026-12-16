// src/lib/auth/origin-guard.ts
// Origin check for the POSTs that set or clear the session cookie (register,
// login, logout) and for the socket handshake.
//
// A browser sends `Origin` on every POST and page script cannot change it, so
// a foreign Origin is a page on another site driving the user's browser: it is
// refused. The allowlist is the one the sockets use (`isOriginAllowed`):
// CLIENT_URL and APP_BASE_URL, the request's own Host, and localhost/LAN
// addresses outside production.
//
// A request with NO Origin is let through. Only a non-browser client (curl,
// a script, an API client) omits it, and such a client chooses its own headers
// anyway, so refusing it would break API use and protect nothing; it matches
// the socket handshake, which also allows a missing Origin.
//
// A server function that answers a refusal returns it as a value, never throws
// a Response: the framework hands a thrown Response to the client untouched, so
// the page would get no message.

import type { OriginRefused } from '@/lib/auth/errors'
import { isOriginAllowed } from '@/lib/net/origins'
import { ORIGIN_REFUSED_MESSAGE } from '@/lib/auth/errors'

/** When each refused origin was last logged, so a retrying user fills the log once per window. */
const logged = new Map<string, number>()
const LOG_WINDOW_MS = 10 * 60_000
const LOGGED_CAP = 100

/**
 * Log a refused origin, at most once per window each. The map never stops
 * logging: a full map drops expired entries, then the oldest, so a client that
 * sends many junk Origins cannot silence the diagnostic.
 */
export function warnRefusedOrigin(
  origin: string | undefined,
  host: string | undefined,
  now: number = Date.now(),
): void {
  const key = (origin ?? '').slice(0, 200)
  const last = logged.get(key)
  if (last !== undefined && now - last < LOG_WINDOW_MS) return
  logged.delete(key)
  if (logged.size >= LOGGED_CAP) {
    for (const [seen, at] of logged) {
      if (now - at >= LOG_WINDOW_MS) logged.delete(seen)
    }
    if (logged.size >= LOGGED_CAP) {
      const oldest = logged.keys().next()
      if (!oldest.done) logged.delete(oldest.value)
    }
  }
  logged.set(key, now)
  console.warn(
    `[auth] Refused Origin ${key} (Host ${host?.slice(0, 200) ?? 'none'}). If this is the address users open, ` +
      'set PUBLIC_ORIGIN (docker stack) or CLIENT_URL / APP_BASE_URL to it; ' +
      'behind a proxy it must forward the browser Host (nginx: proxy_set_header Host $http_host).',
  )
}

/** The value a server function returns when the request carries a foreign Origin, else null. */
export function refuseForeignOrigin(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): OriginRefused | null {
  const origin = request.headers.get('origin') ?? undefined
  const host = request.headers.get('host') ?? undefined
  if (isOriginAllowed(origin, host, env)) return null
  warnRefusedOrigin(origin, host)
  return {
    success: false,
    error: 'ORIGIN_REFUSED',
    message: ORIGIN_REFUSED_MESSAGE,
  }
}
