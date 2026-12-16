// src/lib/csp.ts
// The site-wide Content-Security-Policy and the guard that puts it on every
// response, whatever its status.
//
// Nitro `routeRules` only reach responses the router finishes normally: h3
// returns a non-ok response (3xx redirect, 4xx, 5xx, the SSR error page)
// untouched, so those carried no policy. `ensureDefaultCsp` runs in the
// production server in front of Nitro and sets the header before the handler
// runs, so the handler's own policy (an attachment download's stricter one)
// replaces it.

import type { ServerResponse } from 'node:http'

/** Images may only come from this site, or data:/blob: URLs the canvas and ERD pages make. */
export const APP_IMG_CSP = "img-src 'self' data: blob:"

/**
 * Give `res` the site policy as a default header. A handler that sets its own
 * policy, with `setHeader` or in a `writeHead` header object or list, replaces
 * it, so an attachment download keeps its stricter one. Setting it up front
 * (rather than when headers are written) covers a redirect, 4xx or 5xx the
 * router finishes without ever touching a header.
 */
export function ensureDefaultCsp(res: ServerResponse): void {
  if (!res.hasHeader('content-security-policy')) {
    res.setHeader('Content-Security-Policy', APP_IMG_CSP)
  }
}
