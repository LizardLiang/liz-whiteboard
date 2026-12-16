// src/lib/csp.ts
// The site-wide Content-Security-Policy and the guard that puts it on every
// response, whatever its status.
//
// Nitro `routeRules` only reach responses the router finishes normally: h3
// returns a non-ok response (3xx redirect, 4xx, 5xx, the SSR error page)
// untouched, so those carried no policy. `ensureDefaultCsp` runs in the
// production server in front of Nitro and fills the header in when nothing
// else set it, so an attachment download keeps its own stricter policy.

import type { OutgoingHttpHeaders, ServerResponse } from 'node:http'

/** Images may only come from this site, or data:/blob: URLs the canvas and ERD pages make. */
export const APP_IMG_CSP = "img-src 'self' data: blob:"

type HeaderArg = OutgoingHttpHeaders | Array<string> | string | undefined

function namesCsp(headers: HeaderArg): boolean {
  if (headers === undefined || typeof headers === 'string') return false
  if (Array.isArray(headers)) {
    return headers.some(
      (entry, i) =>
        i % 2 === 0 && entry.toLowerCase() === 'content-security-policy',
    )
  }
  return Object.keys(headers).some(
    (name) => name.toLowerCase() === 'content-security-policy',
  )
}

/** Make `res` carry APP_IMG_CSP unless a handler sets its own policy. */
export function ensureDefaultCsp(res: ServerResponse): void {
  const writeHead = res.writeHead.bind(res) as (
    ...args: Array<unknown>
  ) => ServerResponse
  res.writeHead = ((...args: Array<unknown>) => {
    const last = args[args.length - 1] as HeaderArg
    const given =
      namesCsp(last) || (args.length === 3 && namesCsp(args[1] as HeaderArg))
    if (
      !res.headersSent &&
      !res.hasHeader('content-security-policy') &&
      !given
    ) {
      res.setHeader('Content-Security-Policy', APP_IMG_CSP)
    }
    return writeHead(...args)
  }) as typeof res.writeHead
}
