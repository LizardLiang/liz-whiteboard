// src/lib/oauth/http.ts
// JSON error responses shared by the OAuth endpoints (/token, /oauth/register).

/** An OAuth-style JSON error: `{ error, error_description? }`, never cached. */
export function oauthError(
  error: string,
  description?: string,
  status = 400,
  headers: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      error,
      ...(description ? { error_description: description } : {}),
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...headers,
      },
    },
  )
}

/** The 429 every OAuth endpoint sends when a rate limit refuses a request. */
export function oauthTooManyRequests(
  description: string,
  retryAfterSeconds: number,
): Response {
  return oauthError('too_many_requests', description, 429, {
    'Retry-After': String(retryAfterSeconds),
  })
}
