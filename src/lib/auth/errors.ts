// src/lib/auth/errors.ts
// Auth error response types and type guards.
// Import these directly rather than via middleware to avoid server-only deps in client code.

/**
 * Shared auth error codes — used by server (auth.ts) and client (register.tsx, login.tsx).
 * Keep this file free of server-only imports so it can be imported anywhere.
 */
export const AUTH_ERROR_CODES = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  AUTH_FAILED: 'AUTH_FAILED',
  ORIGIN_REFUSED: 'ORIGIN_REFUSED',
  SESSION_COOKIE_CONFLICT: 'SESSION_COOKIE_CONFLICT',
  CHALLENGE_REQUIRED: 'CHALLENGE_REQUIRED',
  RATE_LIMITED: 'RATE_LIMITED',
  CAPTCHA_FAILED: 'CAPTCHA_FAILED',
  INVALID_TOKEN: 'INVALID_TOKEN',
} as const

/**
 * What the sign-in and register pages show when the Origin check refuses.
 * `address` is the host or origin the server does not know.
 */
export function originRefusedMessage(address: string): string {
  return (
    `${address.slice(0, 100)} is not an address this server signs people in on. ` +
    'Ask the administrator to add it to APP_BASE_URL or CLIENT_URL.'
  )
}

/** What a server function returns (not throws) when the Origin check refuses. */
export type OriginRefused = {
  success: false
  error: typeof AUTH_ERROR_CODES.ORIGIN_REFUSED
  message: string
}

/** Shown when a sign-in, register or sign-out call fails without a specific reason. */
export const GENERIC_AUTH_FAILURE_MESSAGE =
  'Something went wrong. Please try again.'

/** Shown on the sign-in page when the browser sends more than one session cookie. */
export const SESSION_COOKIE_CONFLICT_MESSAGE =
  'Your browser sent more than one session cookie for this site, so you cannot be signed in. ' +
  "Clear this site's cookies, then sign in again."

/** What sign-in and register return, instead of a session, while the browser sends two plain session cookies. */
export type SessionCookieConflict = {
  success: false
  error: typeof AUTH_ERROR_CODES.SESSION_COOKIE_CONFLICT
  message: string
}

export type AuthErrorCode =
  (typeof AUTH_ERROR_CODES)[keyof typeof AUTH_ERROR_CODES]

export type AuthErrorResponse = {
  error: 'UNAUTHORIZED'
  status: 401
}

export type ForbiddenResponse = {
  error: 'FORBIDDEN'
  status: 403
  message: string
}

export function isUnauthorizedError(
  value: unknown,
): value is AuthErrorResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- `value` is genuinely `unknown` at runtime; the `as` cast only narrows the static type for property access, it does not guarantee the shape. This IS the runtime check the type guard exists to perform.
    (value as AuthErrorResponse).error === 'UNAUTHORIZED' &&
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- see above: real runtime check on an unknown value, not a tautology.
    (value as AuthErrorResponse).status === 401
  )
}

export function isForbiddenError(value: unknown): value is ForbiddenResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- `value` is genuinely `unknown` at runtime; the `as` cast only narrows the static type for property access, it does not guarantee the shape. This IS the runtime check the type guard exists to perform.
    (value as ForbiddenResponse).error === 'FORBIDDEN' &&
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- see above: real runtime check on an unknown value, not a tautology.
    (value as ForbiddenResponse).status === 403
  )
}

/**
 * Detects a *thrown* ForbiddenError (server/lib/auth/require-role.ts) after
 * it crosses the TanStack Start server-function wire.
 *
 * Empirically verified (see implementation-notes.md): server-fn errors are
 * always returned with HTTP status 500 by the framework's handler, so the
 * error's own `status`/`errorCode` fields — not the HTTP response status —
 * are what survive serialization. ForbiddenError's own-enumerable instance
 * properties (`status: 403`, `errorCode: 'FORBIDDEN'`) round-trip through
 * TanStack Start's Error serializer (`Object.assign(new Error(...), v)`),
 * but `instanceof ForbiddenError` does NOT survive (class identity is lost —
 * the client receives a plain `Error`). Falls back to a message-text match
 * for defense in depth if the shape changes.
 */
export function isThrownForbiddenError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const withCode = error as Error & { status?: unknown; errorCode?: unknown }
  if (withCode.status === 403 && withCode.errorCode === 'FORBIDDEN') {
    return true
  }
  return error.message === 'You do not have access to this resource.'
}

export type QueryFailureClassification = 'forbidden' | 'generic'

/**
 * Classifies a failed/denied query result as 'forbidden' (viewer lacks
 * VIEWER+ role) or 'generic' (network error, 500, genuine not-found, etc.).
 *
 * Server functions in this codebase use two different denial shapes:
 *   - resolved-value: `{ error: 'FORBIDDEN', status: 403, ... }` returned
 *     (not thrown) — e.g. getProjectPageContent. Pass the query's `data`.
 *   - thrown: `ForbiddenError` rejected — e.g. getWhiteboardWithDiagram.
 *     Pass the query's `error`.
 *
 * Centralizes the FORBIDDEN-vs-generic split used across the project pages
 * and the whiteboard route/canvas so a query failure is never mislabeled
 * "access denied" when it's actually a network error or genuine 404 — and
 * never shown as a generic failure when it's actually a permissions denial.
 */
export function classifyQueryFailure(params: {
  data?: unknown
  error?: unknown
}): QueryFailureClassification {
  if (isForbiddenError(params.data)) return 'forbidden'
  if (isThrownForbiddenError(params.error)) return 'forbidden'
  return 'generic'
}
