// src/lib/safe-redirect.ts
// Guards against open-redirect payloads smuggled through a `redirect` search
// param (e.g. register.tsx/login.tsx, the invite-by-URL flow). Client-safe
// (no server-only imports) — usable in both route components and tests.
//
// The check and the navigation must see the same value: a sink is handed the
// absolute URL whose origin was checked (`sanitizeRedirectHref`), never the raw
// input and never a relative string the browser would parse a second time.

import { z } from 'zod'

/**
 * The `redirect` search param of /login and /register. The router JSON-parses
 * search values, so `?redirect=123` arrives as a number: anything that is not
 * a string becomes `/` instead of failing the page.
 */
export const redirectSearchSchema = z.object({
  redirect: z.string().optional().default('/').catch('/'),
})

/** A stand-in origin for resolving a path where there is no `location`. */
const PLACEHOLDER_ORIGIN = 'http://redirect-check.invalid'

/** How many times a path is percent-decoded before it is refused as too deep. */
const MAX_DECODE_ROUNDS = 4

/** True when `value` has a character the URL parser strips or rewrites: control, space, tab, LF, CR, `\`. */
function isUnsafe(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x5c || code === 0x7f) return true
  }
  return false
}

/**
 * True when `path` holds an unsafe character raw, or in the path part (before
 * `?` or `#`) after percent-decoding it up to MAX_DECODE_ROUNDS times. The
 * query is checked raw only: it legitimately carries `%20` (the /authorize
 * round trip), and only the path decides the host.
 */
function hasUnsafeCharacter(path: string): boolean {
  if (isUnsafe(path)) return true
  let current = path.split(/[?#]/, 1)[0]
  for (let round = 0; round < MAX_DECODE_ROUNDS; round++) {
    let decoded: string
    try {
      decoded = decodeURIComponent(current)
    } catch {
      // A malformed escape cannot be read, so the path is refused.
      return true
    }
    if (decoded === current) return false
    if (isUnsafe(decoded)) return true
    current = decoded
  }
  return true
}

function currentOrigin(): string {
  return typeof location !== 'undefined' && location.origin !== 'null'
    ? location.origin
    : PLACEHOLDER_ORIGIN
}

/** True for the pages a user signs in or signs up on. */
export function isSignInPath(pathname: string): boolean {
  return /^\/(login|register)\/*$/i.test(pathname)
}

/**
 * The URL `path` resolves to on this site, or null when it is not a same-origin
 * path or is a sign-in page (returning there would show the form again). The WHATWG URL parser drops tab, LF and CR, treats `\` as `/` and
 * removes dot segments, so `/\t/evil.example` and `/.//evil.example` would
 * both come out as `//evil.example`: unsafe characters refuse the value, the
 * resolved origin must equal the one resolved against, and a resolved path
 * that starts with `//` is refused.
 */
function resolveSameOrigin(path: string): URL | null {
  if (typeof path !== 'string' || path.length === 0) return null
  if (!path.startsWith('/') || path.startsWith('//')) return null
  if (hasUnsafeCharacter(path)) return null
  const origin = currentOrigin()
  let resolved: URL
  try {
    resolved = new URL(path, origin)
  } catch {
    return null
  }
  if (resolved.origin !== origin) return null
  if (resolved.pathname.startsWith('//')) return null
  // Decoded, as the router reads it. hasUnsafeCharacter proved it decodes.
  if (isSignInPath(decodeURIComponent(resolved.pathname))) return null
  return resolved
}

/**
 * The path+search+hash `path` resolves to on this site, or null. For a router
 * navigation, which cannot leave the origin.
 */
export function resolveSameOriginPath(path: string): string | null {
  const resolved = resolveSameOrigin(path)
  return resolved && resolved.pathname + resolved.search + resolved.hash
}

/** True only for a same-origin path that `resolveSameOriginPath` accepts. */
export function isSafeRedirect(path: string): boolean {
  return resolveSameOrigin(path) !== null
}

/** Returns the resolved same-origin path of `path`, else `fallback` (default '/'). */
export function sanitizeRedirect(path: string, fallback = '/'): string {
  return resolveSameOriginPath(path) ?? fallback
}

/**
 * The absolute URL of the same-origin `path`, else the site root. For a full
 * navigation (`location.assign`): the browser is handed the very URL whose
 * origin was checked, so it has nothing left to re-interpret.
 */
export function sanitizeRedirectHref(path: string): string {
  return (resolveSameOrigin(path) ?? new URL('/', currentOrigin())).href
}
