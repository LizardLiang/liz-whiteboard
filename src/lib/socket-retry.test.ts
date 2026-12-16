// src/lib/socket-retry.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  SERVER_ERROR_MAX_ATTEMPTS,
  SERVER_ERROR_MAX_DELAY_MS,
  createServerErrorRetry,
  serverErrorDelayMs,
} from './socket-retry'

describe('serverErrorDelayMs', () => {
  it('grows with the attempt, is capped, and is jittered into [50%, 100%)', () => {
    expect(serverErrorDelayMs(1, () => 0)).toBe(500)
    expect(serverErrorDelayMs(1, () => 0.9)).toBeLessThan(1000)
    expect(serverErrorDelayMs(2, () => 0)).toBe(1000)
    expect(serverErrorDelayMs(3, () => 0)).toBe(2000)
    expect(serverErrorDelayMs(50, () => 0.999)).toBeLessThanOrEqual(
      SERVER_ERROR_MAX_DELAY_MS,
    )
    expect(serverErrorDelayMs(50, () => 0)).toBe(SERVER_ERROR_MAX_DELAY_MS / 2)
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
    const onGiveUp = vi.fn()
    const retry = createServerErrorRetry(socket, onGiveUp, () => 0)
    return { socket, onGiveUp, retry }
  }

  it('reconnects after the backoff, and a second schedule replaces the first', () => {
    const { socket, retry } = setup()
    retry.schedule()
    retry.schedule()
    vi.advanceTimersByTime(499)
    expect(socket.connect).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1000)
    expect(socket.connect).toHaveBeenCalledTimes(1)
  })

  it('does not reconnect a socket that is already connected', () => {
    const { socket, retry } = setup()
    retry.schedule()
    socket.connected = true
    vi.advanceTimersByTime(60_000)
    expect(socket.connect).not.toHaveBeenCalled()
  })

  it('gives up after the attempt cap, without another timer', () => {
    const { socket, onGiveUp, retry } = setup()
    for (let i = 0; i < SERVER_ERROR_MAX_ATTEMPTS; i++) {
      retry.schedule()
      vi.advanceTimersByTime(60_000)
    }
    expect(socket.connect).toHaveBeenCalledTimes(SERVER_ERROR_MAX_ATTEMPTS)
    expect(onGiveUp).not.toHaveBeenCalled()
    retry.schedule()
    expect(onGiveUp).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(60_000)
    expect(socket.connect).toHaveBeenCalledTimes(SERVER_ERROR_MAX_ATTEMPTS)
  })

  it('reset forgets the attempts and cancel drops the pending retry', () => {
    const { socket, onGiveUp, retry } = setup()
    for (let i = 0; i < SERVER_ERROR_MAX_ATTEMPTS; i++) retry.schedule()
    retry.reset()
    retry.schedule()
    expect(onGiveUp).not.toHaveBeenCalled()
    retry.cancel()
    vi.advanceTimersByTime(60_000)
    expect(socket.connect).not.toHaveBeenCalled()
  })
})
