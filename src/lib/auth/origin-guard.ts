// src/lib/auth/origin-guard.ts
// Origin and Host check for the sign-in calls (register, resend of the sign-up
// email, sign-up completion, login, logout, password reset) and for the socket
// handshake.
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
// A request with NO Origin and a listed Host is let through unless the browser's
// Sec-Fetch-Site header says it came from another site (`isSameOriginRequest`,
// the check the server functions and upload routes share). Only a non-browser
// client (curl, a script, an API client) omits both, and such a client chooses
// its own headers anyway, so refusing it would break API use and protect nothing.
//
// A server function that answers a refusal returns it as a value, never throws
// a Response: the framework hands a thrown Response to the client untouched, so
// the page would get no message.

import type { OriginRefused } from '@/lib/auth/errors'
import { requestScheme } from '@/lib/auth/cookies'
import { AUTH_ERROR_CODES, originRefusedMessage } from '@/lib/auth/errors'
import { isSameOriginRequest } from '@/lib/net/origins'
import { processShared } from '@/lib/process-shared'

const LOG_WINDOW_MS = 10 * 60_000
/** Lines of one kind the whole process writes per window, whoever sends the requests. */
const LOG_LINES_PER_WINDOW = 20
/** Refused keys counted after the budget is spent, so the summary can name repeat offenders. */
const SUPPRESSED_KEYS_TRACKED = 50
const SUMMARY_KEYS_NAMED = 5

/** Each kind has its own lines, so that a flood of one cannot hide another. */
type LogKind =
  | 'refused addresses'
  | 'redirects to the issuer'
  | 'refused logins'
  | 'refused socket tokens'
  | 'unreadable requests'

interface RefusalLog {
  /** When each refused address was last logged, so a retrying user fills the log once per window. */
  logged: Map<string, number>
  /** Refusals per key that the budget kept out of the log, for the summary. */
  suppressedKeys: Map<string, number>
  windowStart: number
  lines: number
  suppressed: number
}

// The budget is the process's, and server.prod.ts loads this module twice.
const logs = processShared('refusalLogs', () => new Map<LogKind, RefusalLog>())

function logOf(kind: LogKind): RefusalLog {
  let log = logs.get(kind)
  if (!log) {
    log = {
      logged: new Map(),
      suppressedKeys: new Map(),
      windowStart: 0,
      lines: 0,
      suppressed: 0,
    }
    logs.set(kind, log)
  }
  return log
}

/** Forget every counter (tests). */
export function resetRefusalLog(): void {
  logs.clear()
}

function suppressedSummary(state: RefusalLog): string {
  const repeated = [...state.suppressedKeys]
    .filter(([, n]) => n > 1)
    .sort((a, b) => b[1] - a[1])
    .slice(0, SUMMARY_KEYS_NAMED)
    .map(([key, n]) => `${key} x${n}`)
  return repeated.length > 0
    ? ` Seen more than once: ${repeated.join('; ')}.`
    : ''
}

/**
 * Write one warning line unless the window already holds a line for this key or
 * `LOG_LINES_PER_WINDOW` lines of this kind, so a client that sends a fresh junk value
 * per request cannot grow the log without bound. The first line of the next
 * window says how many the line budget dropped (repeats of a key already logged
 * are not counted). The window rolls forward when the clock steps backwards too.
 */
function logWithinBudget(
  kind: LogKind,
  key: string,
  line: string,
  now: number,
): void {
  const state = logOf(kind)
  if (now < state.windowStart || now - state.windowStart >= LOG_WINDOW_MS) {
    if (state.suppressed > 0) {
      console.warn(
        `[auth] ${state.suppressed} more log lines (${kind}) were not logged in the last ${LOG_WINDOW_MS / 60_000} minutes.${suppressedSummary(state)}`,
      )
    }
    state.logged.clear()
    state.suppressedKeys.clear()
    state.windowStart = now
    state.lines = 0
    state.suppressed = 0
  }
  if (state.logged.has(key)) return
  if (state.lines >= LOG_LINES_PER_WINDOW) {
    state.suppressed++
    const seen = state.suppressedKeys.get(key)
    if (seen !== undefined) state.suppressedKeys.set(key, seen + 1)
    else if (state.suppressedKeys.size < SUPPRESSED_KEYS_TRACKED)
      state.suppressedKeys.set(key, 1)
    return
  }
  state.lines++
  state.logged.set(key, now)
  console.warn(line)
}

/** Log a refused request, once per window for each distinct origin (see `logWithinBudget`). */
export function warnRefusedOrigin(
  origin: string | undefined,
  host: string | undefined,
  now: number = Date.now(),
): void {
  const key = (origin ?? `(no Origin) Host ${host ?? 'none'}`).slice(0, 200)
  logWithinBudget(
    'refused addresses',
    key,
    `[auth] Refused ${key} (Host ${host?.slice(0, 200) ?? 'none'}). If this is the address users open, ` +
      'set PUBLIC_ORIGIN (docker stack) or APP_BASE_URL / CLIENT_URL to it; ' +
      'behind a proxy it must forward the browser Host (nginx: proxy_set_header Host $http_host).',
    now,
  )
}

/** Log an /authorize request sent on to the issuer, once per window for each distinct Host, the Host cut to 255 characters. */
export function warnAuthorizeRedirected(
  host: string,
  target: string,
  now: number = Date.now(),
): void {
  const shown = host.slice(0, 255)
  logWithinBudget(
    'redirects to the issuer',
    shown,
    `[oauth] /authorize reached ${shown}, not the issuer: redirecting to ${target}`,
    now,
  )
}

/** A login refused by the per-address limit, once per window for each address. */
export function warnLoginRateLimited(
  ip: string,
  now: number = Date.now(),
): void {
  logWithinBudget(
    'refused logins',
    ip,
    `[auth] Login refused: IP rate limit reached (ip=${ip})`,
    now,
  )
}

/** The name and the start of the message of an error, on one line. */
function shortError(error: unknown): string {
  if (!(error instanceof Error)) return 'a value that is not an Error'
  return `${error.name}: ${JSON.stringify(error.message.slice(0, 200))}`
}

/**
 * A socket handshake whose token was refused, once per window for each kind of
 * error, with the cause (a database that cannot be read) where there is one.
 */
export function warnRefusedSocketToken(
  error: unknown,
  now: number = Date.now(),
): void {
  const { name, code, cause } = (error ?? {}) as {
    name?: string
    code?: string
    cause?: unknown
  }
  logWithinBudget(
    'refused socket tokens',
    `${code ?? name}`,
    `[collab] JWT auth failed: ${shortError(error)}${cause instanceof Error ? ` (${shortError(cause)})` : ''}`,
    now,
  )
}

/** A server-function call whose request could not be read, once per window. */
export function warnUnreadableServerFn(
  error: unknown,
  now: number = Date.now(),
): void {
  logWithinBudget(
    'unreadable requests',
    'server-fn',
    `[server-fn] Refused a call whose request could not be read: ${shortError(error)}`,
    now,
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
  if (!hostRefused && isSameOriginRequest(request, env)) return null
  warnRefusedOrigin(hostRefused ? undefined : origin, host)
  return {
    success: false,
    error: AUTH_ERROR_CODES.ORIGIN_REFUSED,
    message: originRefusedMessage(
      hostRefused ? (host ?? 'This address') : (origin ?? 'This address'),
    ),
  }
}
