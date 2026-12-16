// src/lib/auth/origin-guard.ts
// Origin check for the POSTs that set or clear the session cookie (register,
// login, logout).
//
// A browser sends `Origin` on every POST and page script cannot change it, so
// a foreign Origin is a page on another site driving the user's browser: it is
// refused with 403. The allowlist is the one the sockets use: CLIENT_URL and
// APP_BASE_URL, the request's own Host (or the trusted X-Forwarded-Host), and
// localhost/LAN addresses outside production.
//
// A request with NO Origin is let through. Only a non-browser client (curl,
// a script, an API client) omits it, and such a client chooses its own headers
// anyway, so refusing it would break API use and protect nothing; it matches
// the socket handshake, which also allows a missing Origin.

import { isRequestOriginAllowed } from '@/lib/net/origins'

/** Throws a 403 Response when the request carries a foreign Origin. */
export function assertAllowedOrigin(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (isRequestOriginAllowed(request.headers, env)) return
  throw new Response('Forbidden: Origin not allowed', { status: 403 })
}
