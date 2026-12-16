// src/lib/safe-redirect.ts
// Guards against open-redirect payloads smuggled through a `redirect` search
// param (e.g. register.tsx/login.tsx, the invite-by-URL flow). Client-safe
// (no server-only imports) — usable in both route components and tests.

/** A stand-in origin for resolving a path where there is no `location`. */
const PLACEHOLDER_ORIGIN = 'http://redirect-check.invalid'

/** A character the URL parser strips or rewrites: control, space, tab, LF, CR, `\`. */
function hasUnsafeCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || code === 0x5c || code === 0x7f) return true
  }
  return false
}

/**
 * True when `value`, or any percent-decoded form of it, holds an unsafe
 * character. Applied to the path only: a query value legitimately carries
 * `%20` (the /authorize round trip), and only the path decides the host.
 */
function hasUnsafeChar(value: string): boolean {
  let current = value
  for (let round = 0; round < 4; round++) {
    if (hasUnsafeCharacter(current)) return true
    let decoded: string
    try {
      decoded = decodeURIComponent(current)
    } catch {
      // A malformed escape cannot decode to anything, but fail closed on '%5c' style leftovers.
      return /%(?:0[0-9a-f]|1[0-9a-f]|20|5c|7f)/i.test(current)
    }
    if (decoded === current) return false
    current = decoded
  }
  return true
}

/**
 * The path+search+hash `path` resolves to on this site, or null when it is not
 * a same-origin path. The WHATWG URL parser drops tab, LF and CR and treats `\`
 * as `/`, so `/\t/evil.example` would resolve to `//evil.example`: any such
 * character (raw or percent-encoded) refuses the value, and the resolved URL
 * must keep the origin it was resolved against.
 */
export function resolveSameOriginPath(path: string): string | null {
  if (typeof path !== 'string' || path.length === 0) return null
  if (!path.startsWith('/') || path.startsWith('//')) return null
  if (hasUnsafeCharacter(path)) return null
  if (hasUnsafeChar(path.split(/[?#]/, 1)[0])) return null
  const origin =
    typeof location !== 'undefined' && location.origin !== 'null'
      ? location.origin
      : PLACEHOLDER_ORIGIN
  let resolved: URL
  try {
    resolved = new URL(path, origin)
  } catch {
    return null
  }
  if (resolved.origin !== origin) return null
  return resolved.pathname + resolved.search + resolved.hash
}

/** True only for a same-origin path that `resolveSameOriginPath` accepts. */
export function isSafeRedirect(path: string): boolean {
  return resolveSameOriginPath(path) !== null
}

/** Returns the resolved same-origin path of `path`, else `fallback` (default '/'). */
export function sanitizeRedirect(path: string, fallback = '/'): string {
  return resolveSameOriginPath(path) ?? fallback
}
