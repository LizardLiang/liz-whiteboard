// src/lib/socket-retry.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SERVER_ERROR_LONG_OUTAGE_ATTEMPTS,
  SERVER_ERROR_MAX_DELAY_MS,
  createServerErrorRetry,
  serverErrorDelayMs,
  wireServerErrorRetry,
} from './socket-retry'
import {
  CONNECTED_EVENT,
  SERVER_ERROR_EVENT,
  SERVER_ERROR_HANDSHAKE,
  UNAUTHORIZED_HANDSHAKE,
} from '@/lib/socket-protocol'

describe('serverErrorDelayMs', () => {
  it('grows with the attempt, is capped, and is jittered into [50%, 100%)', () => {
    expect(serverErrorDelayMs(1, () => 0)).toBe(1000)
    expect(serverErrorDelayMs(1, () => 0.9)).toBeLessThan(2000)
    expect(serverErrorDelayMs(2, () => 0)).toBe(2000)
    expect(serverErrorDelayMs(3, () => 0)).toBe(4000)
    expect(serverErrorDelayMs(50, () => 0.999)).toBeLessThanOrEqual(
      SERVER_ERROR_MAX_DELAY_MS,
    )
    expect(serverErrorDelayMs(50, () => 0)).toBe(SERVER_ERROR_MAX_DELAY_MS / 2)
  })

  it('spreads clients cut on the same tick over a full second on the first retry', () => {
    const delays = [0, 0.25, 0.5, 0.75, 0.999].map((r) =>
      serverErrorDelayMs(1, () => r),
    )
    expect(Math.max(...delays) - Math.min(...delays)).toBeGreaterThanOrEqual(
      999 - 1,
    )
  })

  it('gives different clients different delays', () => {
    expect(serverErrorDelayMs(3, () => 0.1)).not.toBe(
      serverErrorDelayMs(3, () => 0.9),
    )
  })
})

describe('createServerErrorRetry', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function setup() {
    const socket = { connected: false, connect: vi.fn() }
    const onLongOutage = vi.fn()
    const retry = createServerErrorRetry(socket, onLongOutage, () => 0)
    return { socket, onLongOutage, retry }
  }

  it('reconnects after the backoff, and a second schedule replaces the first', () => {
    const { socket, retry } = setup()
    retry.schedule()
    retry.schedule()
    vi.advanceTimersByTime(1999)
    expect(socket.connect).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(socket.connect).toHaveBeenCalledTimes(1)
  })

  it('does not reconnect a socket that is already connected', () => {
    const { socket, retry } = setup()
    retry.schedule()
    socket.connected = true
    vi.advanceTimersByTime(60_000)
    expect(socket.connect).not.toHaveBeenCalled()
  })

  it('announces a long outage once, and keeps retrying at the ceiling', () => {
    const { socket, onLongOutage, retry } = setup()
    for (let i = 0; i < SERVER_ERROR_LONG_OUTAGE_ATTEMPTS; i++) {
      retry.schedule()
      vi.advanceTimersByTime(60_000)
    }
    expect(socket.connect).toHaveBeenCalledTimes(
      SERVER_ERROR_LONG_OUTAGE_ATTEMPTS,
    )
    expect(onLongOutage).not.toHaveBeenCalled()

    for (let i = 0; i < 3; i++) {
      retry.schedule()
      expect(onLongOutage).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(SERVER_ERROR_MAX_DELAY_MS / 2 - 1)
      expect(socket.connect).toHaveBeenCalledTimes(
        SERVER_ERROR_LONG_OUTAGE_ATTEMPTS + i,
      )
      vi.advanceTimersByTime(1)
      expect(socket.connect).toHaveBeenCalledTimes(
        SERVER_ERROR_LONG_OUTAGE_ATTEMPTS + i + 1,
      )
    }
  })

  it('a double schedule for one failure leaves one timer and counts both', () => {
    const { socket, retry } = setup()
    retry.schedule()
    retry.schedule()
    vi.advanceTimersByTime(60_000)
    expect(socket.connect).toHaveBeenCalledTimes(1)
  })

  it('every attempt from 1 to the ceiling waits inside its jitter bounds', () => {
    for (let attempt = 1; attempt <= 8; attempt++) {
      const ceiling = Math.min(SERVER_ERROR_MAX_DELAY_MS, 1000 * 2 ** attempt)
      expect(serverErrorDelayMs(attempt, () => 0)).toBe(ceiling / 2)
      expect(serverErrorDelayMs(attempt, () => 0.999)).toBeLessThanOrEqual(
        ceiling,
      )
      expect(serverErrorDelayMs(attempt, () => 0.5)).toBe(ceiling * 0.75)
    }
  })

  it('reset forgets the attempts and cancel drops the pending retry', () => {
    const { socket, onLongOutage, retry } = setup()
    for (let i = 0; i < SERVER_ERROR_LONG_OUTAGE_ATTEMPTS + 1; i++) {
      retry.schedule()
    }
    expect(onLongOutage).toHaveBeenCalledTimes(1)
    expect(retry.announced()).toBe(true)
    retry.reset()
    expect(retry.announced()).toBe(false)
    for (let i = 0; i < SERVER_ERROR_LONG_OUTAGE_ATTEMPTS; i++) retry.schedule()
    expect(onLongOutage).toHaveBeenCalledTimes(1)
    retry.cancel()
    vi.advanceTimersByTime(60_000)
    expect(socket.connect).not.toHaveBeenCalled()
  })

  describe('online and visibilitychange', () => {
    function visibility(state: 'visible' | 'hidden') {
      Object.defineProperty(document, 'visibilityState', {
        value: state,
        configurable: true,
      })
      document.dispatchEvent(new Event('visibilitychange'))
    }
    afterEach(() => visibility('visible'))

    it('retries at once when the browser comes back online', () => {
      const { socket, retry } = setup()
      retry.schedule()
      window.dispatchEvent(new Event('online'))
      expect(socket.connect).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(60_000)
      expect(socket.connect).toHaveBeenCalledTimes(1)
    })

    it('retries when the tab becomes visible, not when it is hidden', () => {
      const { socket, retry } = setup()
      retry.schedule()
      visibility('hidden')
      expect(socket.connect).not.toHaveBeenCalled()
      visibility('visible')
      expect(socket.connect).toHaveBeenCalledTimes(1)
    })

    it('does nothing once cancelled or reset (a revoked or signed-out user)', () => {
      const { socket, retry } = setup()
      retry.schedule()
      retry.cancel()
      window.dispatchEvent(new Event('online'))
      visibility('visible')
      retry.schedule()
      retry.reset()
      window.dispatchEvent(new Event('online'))
      expect(socket.connect).not.toHaveBeenCalled()
    })

    it('does not reconnect a socket that is already connected', () => {
      const { socket, retry } = setup()
      retry.schedule()
      socket.connected = true
      window.dispatchEvent(new Event('online'))
      expect(socket.connect).not.toHaveBeenCalled()
    })
  })
})

describe('wireServerErrorRetry (the glue both socket hooks share)', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  function fakeSocket() {
    const handlers = new Map<string, Array<(...args: Array<any>) => void>>()
    const socket = {
      connected: false,
      connect: vi.fn(),
      on: (event: string, handler: (...args: Array<any>) => void) => {
        handlers.set(event, [...(handlers.get(event) ?? []), handler])
      },
    }
    const fire = (event: string, ...args: Array<unknown>) =>
      handlers.get(event)?.forEach((h) => h(...args))
    return { socket, fire }
  }

  it('retries after a handshake SERVER_ERROR and resets on admission', () => {
    const { socket, fire } = fakeSocket()
    const onServerFault = vi.fn()
    const onAdmitted = vi.fn()
    const wiring = wireServerErrorRetry(
      socket,
      { onLongOutage: vi.fn(), onServerFault, onAdmitted },
      () => 0,
    )
    fire('connect_error', new Error(SERVER_ERROR_HANDSHAKE))
    expect(onServerFault).toHaveBeenCalledTimes(1)
    expect(wiring.cutByServerError()).toBe(true)
    vi.advanceTimersByTime(1000)
    expect(socket.connect).toHaveBeenCalledTimes(1)

    fire('connect')
    expect(wiring.cutByServerError()).toBe(false)
    fire(CONNECTED_EVENT, {})
    expect(onAdmitted).toHaveBeenCalledTimes(1)
  })

  it('retries after server_error then a server disconnect, but not after a refusal', () => {
    const { socket, fire } = fakeSocket()
    const onRefused = vi.fn()
    wireServerErrorRetry(socket, { onLongOutage: vi.fn(), onRefused }, () => 0)
    fire(SERVER_ERROR_EVENT)
    fire('disconnect', 'io server disconnect')
    vi.advanceTimersByTime(2000)
    expect(socket.connect).toHaveBeenCalledTimes(1)

    fire('connect')
    fire('disconnect', 'io server disconnect')
    expect(onRefused).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(60_000)
    expect(socket.connect).toHaveBeenCalledTimes(1)
  })

  it('cancels the retry on UNAUTHORIZED and leaves it alone on a transport close', () => {
    const { socket, fire } = fakeSocket()
    const onUnauthorized = vi.fn()
    wireServerErrorRetry(
      socket,
      { onLongOutage: vi.fn(), onUnauthorized },
      () => 0,
    )
    fire('connect_error', new Error(SERVER_ERROR_HANDSHAKE))
    fire('disconnect', 'transport close')
    vi.advanceTimersByTime(1000)
    expect(socket.connect).toHaveBeenCalledTimes(1)

    fire('connect_error', new Error(SERVER_ERROR_HANDSHAKE))
    fire('connect_error', new Error(UNAUTHORIZED_HANDSHAKE))
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(60_000)
    expect(socket.connect).toHaveBeenCalledTimes(1)
  })
})
