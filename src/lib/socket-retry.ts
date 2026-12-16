// src/lib/socket-retry.ts
// Client-side retry for a socket the server could not check (its database was
// unreachable): the handshake answers SERVER_ERROR, or an open socket is cut
// with a `server_error` event. socket.io-client treats both as final and never
// reconnects by itself, so each hook asks for the reconnect here.
//
// The delay grows with each attempt, is capped, and is jittered so every client
// cut on the same server tick does not return on the same tick. The retry never
// stops by itself: past the attempt count the caller is told once that the
// outage is long (so it can show the disconnected state) and attempts go on at
// the delay ceiling, one handshake per client every 7.5 to 15 seconds. The
// browser coming back online, or the tab becoming visible, retries at once.
// Every attempt is a fresh handshake, so a user whose access was removed is
// refused again and a session that ended answers UNAUTHORIZED (which the hook
// handles by cancelling the retry).

/** The handshake error the server sends when the session lookup fails. */
export const SERVER_ERROR_HANDSHAKE = 'SERVER_ERROR'
/** The handshake error that means the session is gone. */
export const UNAUTHORIZED_HANDSHAKE = 'UNAUTHORIZED'
/** The event the server sends before it cuts a socket over its own fault. */
export const SERVER_ERROR_EVENT = 'server_error'

export const SERVER_ERROR_BASE_DELAY_MS = 1_000
export const SERVER_ERROR_MAX_DELAY_MS = 15_000
/** Attempts after which the caller is told the outage is long. */
export const SERVER_ERROR_LONG_OUTAGE_ATTEMPTS = 6

/**
 * Delay before retry number `attempt` (1-based): exponential from the base,
 * capped, then scaled by a random factor in [0.5, 1) so no two clients line up.
 */
export function serverErrorDelayMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const exponential = SERVER_ERROR_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1)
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
  }
}
