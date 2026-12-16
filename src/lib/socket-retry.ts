// src/lib/socket-retry.ts
// Client-side retry for a socket the server could not check (its database was
// unreachable): the handshake answers SERVER_ERROR, or an open socket is cut
// with a `server_error` event. socket.io-client treats both as final and never
// reconnects by itself, so wireServerErrorRetry (shared by every socket hook)
// asks for the reconnect.
//
// The delay grows with each attempt, is capped, and is jittered so every client
// cut on the same server tick does not return on the same tick. The retry never
// stops by itself: past the attempt count the caller is told once that the
// outage is long (so it can show the disconnected state) and attempts go on at
// the delay ceiling, one handshake per client every 7.5 to 15 seconds. The
// browser coming back online, or the tab becoming visible, retries at once.
// Every attempt is a fresh handshake, so a user whose access was removed is
// refused again and a session that ended answers UNAUTHORIZED, which
// wireServerErrorRetry handles by cancelling the retry.

import {
  CONNECTED_EVENT,
  SERVER_ERROR_EVENT,
  SERVER_ERROR_HANDSHAKE,
  UNAUTHORIZED_HANDSHAKE,
} from '@/lib/socket-protocol'

/** What a `connect_error` says about the handshake, or null for any other error. */
function handshakeErrorKind(error: {
  message?: string
}): 'server' | 'unauthorized' | null {
  if (error.message === SERVER_ERROR_HANDSHAKE) return 'server'
  if (error.message === UNAUTHORIZED_HANDSHAKE) return 'unauthorized'
  return null
}

export const SERVER_ERROR_BASE_DELAY_MS = 1_000
export const SERVER_ERROR_MAX_DELAY_MS = 15_000
/** Attempts after which the caller is told the outage is long. */
export const SERVER_ERROR_LONG_OUTAGE_ATTEMPTS = 6

/**
 * Delay before retry number `attempt` (1-based): the ceiling doubles from twice
 * the base (so the first retry already spreads over a full second, 1 to 2 s),
 * is capped, and the delay is the ceiling scaled by a random factor in
 * [0.5, 1) so no two clients line up.
 */
export function serverErrorDelayMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const exponential = SERVER_ERROR_BASE_DELAY_MS * 2 ** Math.max(1, attempt)
  const capped = Math.min(SERVER_ERROR_MAX_DELAY_MS, exponential)
  return Math.round(capped * (0.5 + random() * 0.5))
}

interface RetrySocket {
  connected: boolean
  connect: () => unknown
}

export interface ServerErrorRetry {
  /** Ask for a reconnect after the next backoff. */
  schedule: () => void
  /** A connection succeeded: forget the attempts. */
  reset: () => void
  /** Drop a pending retry (unmount, or the failure turned out to be final). */
  cancel: () => void
  /** True once the outage was announced as long, until a connection succeeds. */
  announced: () => boolean
}

export function createServerErrorRetry(
  socket: RetrySocket,
  onLongOutage: () => void,
  random: () => number = Math.random,
): ServerErrorRetry {
  let attempts = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let armed = false
  let announced = false

  const clearTimer = () => {
    if (timer) clearTimeout(timer)
    timer = null
  }

  const tryNow = () => {
    clearTimer()
    if (!socket.connected) socket.connect()
  }

  // The network came back or the tab was brought forward: waiting out the rest
  // of a long delay would leave the board stale for no reason.
  const wake = () => {
    if (!armed) return
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden'
    )
      return
    tryNow()
  }

  const detach = () => {
    if (typeof window === 'undefined') return
    window.removeEventListener('online', wake)
    document.removeEventListener('visibilitychange', wake)
  }

  const cancel = () => {
    clearTimer()
    armed = false
    detach()
  }

  return {
    schedule() {
      clearTimer()
      if (!armed && typeof window !== 'undefined') {
        window.addEventListener('online', wake)
        document.addEventListener('visibilitychange', wake)
      }
      armed = true
      attempts += 1
      if (attempts > SERVER_ERROR_LONG_OUTAGE_ATTEMPTS && !announced) {
        announced = true
        onLongOutage()
      }
      timer = setTimeout(tryNow, serverErrorDelayMs(attempts, random))
    },
    reset() {
      cancel()
      attempts = 0
      announced = false
    },
    cancel,
    announced: () => announced,
  }
}

interface WiredSocket extends RetrySocket {
  on: (event: string, handler: (...args: Array<any>) => void) => unknown
}

export interface ServerErrorWiringOptions {
  /** The outage became long: show the disconnected state. */
  onLongOutage: () => void
  /** The server admitted the socket (its handlers exist). */
  onAdmitted?: () => void
  /** The server could not check the session, by handshake or by cutting the socket. */
  onServerFault?: () => void
  /** The server refused the socket on purpose (access removed): nothing to retry. */
  onRefused?: () => void
  /** The handshake said the session is gone. */
  onUnauthorized?: () => void
}

export interface ServerErrorWiring {
  retry: ServerErrorRetry
  /** True from a server fault until the next transport connect. */
  cutByServerError: () => boolean
  /** True for a connect_error this wiring already handled (retry or sign-in). */
  handlesConnectError: (error: { message?: string }) => boolean
}

/**
 * The retry glue every socket hook needs, in one place: when the server could
 * not check the session (handshake SERVER_ERROR, or a server_error event
 * before it cuts the socket) the retry is scheduled; an admission resets it;
 * a refusal or a gone session cancels it, so an armed retry from an earlier
 * fault never reconnects a socket the server turned away. A transport close
 * is socket.io's own to reconnect and leaves the retry alone.
 */
export function wireServerErrorRetry(
  socket: WiredSocket,
  options: ServerErrorWiringOptions,
  random?: () => number,
): ServerErrorWiring {
  const retry = createServerErrorRetry(socket, options.onLongOutage, random)
  let cut = false

  socket.on('connect', () => {
    cut = false
  })
  // Only an admitted socket proves the server works: a connect that is then
  // cut with server_error keeps the backoff.
  socket.on(CONNECTED_EVENT, () => {
    retry.reset()
    options.onAdmitted?.()
  })
  socket.on(SERVER_ERROR_EVENT, () => {
    cut = true
    options.onServerFault?.()
  })
  socket.on('disconnect', (reason: string) => {
    if (reason !== 'io server disconnect') return
    if (cut) {
      retry.schedule()
    } else {
      retry.cancel()
      options.onRefused?.()
    }
  })
  socket.on('connect_error', (error: { message?: string }) => {
    const kind = handshakeErrorKind(error)
    if (kind === 'server') {
      cut = true
      options.onServerFault?.()
      retry.schedule()
    } else if (kind === 'unauthorized') {
      retry.cancel()
      options.onUnauthorized?.()
    }
  })

  return {
    retry,
    cutByServerError: () => cut,
    handlesConnectError: (error) => handshakeErrorKind(error) !== null,
  }
}
