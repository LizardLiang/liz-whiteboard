// src/lib/socket-retry.ts
// Client-side retry for a socket the server could not check (its database was
// unreachable): the handshake answers SERVER_ERROR, or an open socket is cut
// with a `server_error` event. socket.io-client treats both as final and never
// reconnects by itself, so each hook asks for the reconnect here.
//
// The delay grows with each attempt, is capped, and is jittered so every client
// cut on the same server tick does not return on the same tick. After the
// attempt cap the caller is told to give up (the connection state becomes
// `disconnected`).

/** The handshake error the server sends when the session lookup fails. */
export const SERVER_ERROR_HANDSHAKE = 'SERVER_ERROR'
/** The handshake error that means the session is gone. */
export const UNAUTHORIZED_HANDSHAKE = 'UNAUTHORIZED'

export const SERVER_ERROR_BASE_DELAY_MS = 1_000
export const SERVER_ERROR_MAX_DELAY_MS = 15_000
export const SERVER_ERROR_MAX_ATTEMPTS = 6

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
  /** Ask for a reconnect after the next backoff, or give up past the cap. */
  schedule: () => void
  /** A connection succeeded: forget the attempts. */
  reset: () => void
  /** Drop a pending retry (unmount, or the failure turned out to be final). */
  cancel: () => void
}

export function createServerErrorRetry(
  socket: RetrySocket,
  onGiveUp: () => void,
  random: () => number = Math.random,
): ServerErrorRetry {
  let attempts = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  const cancel = () => {
    if (timer) clearTimeout(timer)
    timer = null
  }

  return {
    schedule() {
      cancel()
      attempts += 1
      if (attempts > SERVER_ERROR_MAX_ATTEMPTS) {
        onGiveUp()
        return
      }
      timer = setTimeout(
        () => {
          timer = null
          if (!socket.connected) socket.connect()
        },
        serverErrorDelayMs(attempts, random),
      )
    },
    reset() {
      cancel()
      attempts = 0
    },
    cancel,
  }
}
