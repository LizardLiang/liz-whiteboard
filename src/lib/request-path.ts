// src/lib/request-path.ts
// Turns the request line and Host header of an incoming HTTP request into a
// decoded pathname without ever throwing. A malformed percent escape or a Host
// that is not a valid authority used to raise out of the production server's
// request callback and take the whole process down.

/**
 * The decoded pathname of a request, or `null` when the request is malformed:
 * a Host header that is not a valid authority, a percent escape that is not
 * valid UTF-8, or a path that does not parse. The caller answers 400.
 */
export function decodeRequestPath(
  rawUrl: string | undefined,
  hostHeader: string | undefined,
): string | null {
  try {
    const url = new URL(rawUrl || '/', `http://${hostHeader}`)
    return decodeURIComponent(url.pathname)
  } catch {
    return null
  }
}
