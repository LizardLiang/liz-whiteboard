// src/lib/auth/origin-guard.ts
// Origin and Host check for the POSTs that set or clear the session cookie
// (register, login, logout) and for the socket handshake.
//
// Two refusals, both answered with a message the page shows:
//   - a Host the deployment does not list (production only, see
//     `requestSchemeOf`): no session can be set or read on it, so signing in
//     there would loop. This applies to a request with no Origin too.
//   - a foreign Origin: a page on another site driving the user's browser. A
//     browser sends `Origin` on every POST and page script cannot change it. The
//     allowlist is the one the sockets use (`isOriginAllowed`): CLIENT_URL and
//     APP_BASE_URL, the request's own Host (a configured one in production), and
//     localhost/LAN addresses outside production.
//
// A request with NO Origin and a listed Host is let through. Only a non-browser
// client (curl, a script, an API client) omits it, and such a client chooses its
// own headers anyway, so refusing it would break API use and protect nothing;
// it matches the socket handshake, which also allows a missing Origin.
//
// A server function that answers a refusal returns it as a value, never throws
// a Response: the framework hands a thrown Response to the client untouched, so
// the page would get no message.

import type { OriginRefused } from '@/lib/auth/errors'
import { requestScheme } from '@/lib/auth/cookies'
import { AUTH_ERROR_CODES, originRefusedMessage } from '@/lib/auth/errors'
import { isOriginAllowed } from '@/lib/net/origins'

/** When each refused address was last logged, so a retrying user fills the log once per window. */
const logged = new Map<string, number>()
const LOG_WINDOW_MS = 10 * 60_000
const LOGGED_CAP = 100
/** Lines the whole process writes per window, whoever sends the refused requests. */
const LOG_LINES_PER_WINDOW = 20

const budget = { windowStart: 0, lines: 0, suppressed: 0 }

/**
 * Log a refused request, at most once per window for each distinct origin and
 * at most `LOG_LINES_PER_WINDOW` lines per window in all, so a client that sends
 * a fresh junk Origin per request cannot grow the log without bound. The first
 * refusal of the next window writes one line saying how many were not logged.
 * The per-origin map is capped too: a full map drops expired entries, then the
 * oldest.
 */
export function warnRefusedOrigin(
  origin: string | undefined,
  host: string | undefined,
  now: number = Date.now(),
): void {
  if (now - budget.windowStart >= LOG_WINDOW_MS) {
    if (budget.suppressed > 0) {
      console.warn(
        `[auth] ${budget.suppressed} more refused origins were not logged in the last ${LOG_WINDOW_MS / 60_000} minutes.`,
      )
    }
    budget.windowStart = now
    budget.lines = 0
    budget.suppressed = 0
  }
  const key = (origin ?? `(no Origin) Host ${host ?? 'none'}`).slice(0, 200)
  const last = logged.get(key)
  if (last !== undefined && now - last < LOG_WINDOW_MS) return
  if (budget.lines >= LOG_LINES_PER_WINDOW) {
    budget.suppressed++
    return
  }
  budget.lines++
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
    `[auth] Refused ${key} (Host ${host?.slice(0, 200) ?? 'none'}). If this is the address users open, ` +
      'set PUBLIC_ORIGIN (docker stack) or APP_BASE_URL / CLIENT_URL to it; ' +
      'behind a proxy it must forward the browser Host (nginx: proxy_set_header Host $http_host).',
  )
}

/** The value a server function returns when the request is refused, else null. */
export function refuseForeignOrigin(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): OriginRefused | null {
  const origin = request.headers.get('origin') ?? undefined
  const host = request.headers.get('host') ?? undefined
  const hostRefused = requestScheme(request, env) === null
  if (!hostRefused && isOriginAllowed(origin, host, env)) return null
  warnRefusedOrigin(hostRefused ? undefined : origin, host)
  return {
    success: false,
    error: AUTH_ERROR_CODES.ORIGIN_REFUSED,
    message: originRefusedMessage(
      hostRefused ? (host ?? 'This address') : (origin ?? 'This address'),
    ),
  }
}
