// src/hooks/use-issue-board-sync.test.ts
// What a push event refetches. The socket wiring itself needs a browser and
// the production server (`io` is null under the dev Vite process); the e2e
// asserts persistence through reload for the same reason.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook } from '@testing-library/react'
import { toast } from 'sonner'
import { applyIssueBoardEvent, useIssueBoardSync } from './use-issue-board-sync'
import type { QueryClient } from '@tanstack/react-query'

type Handler = (...args: Array<unknown>) => void
const handlers = new Map<string, Handler>()
const mockSocket = {
  connected: false,
  on: vi.fn((event: string, handler: Handler) => {
    handlers.set(event, handler)
  }),
  io: { on: vi.fn() },
  connect: vi.fn(),
  disconnect: vi.fn(),
}

vi.mock('socket.io-client', () => ({ io: vi.fn(() => mockSocket) }))
vi.mock('sonner', () => ({
  toast: { warning: vi.fn(), dismiss: vi.fn() },
}))
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}))

function fakeClient() {
  const invalidateQueries = vi.fn().mockResolvedValue(undefined)
  return {
    client: { invalidateQueries } as unknown as QueryClient,
    invalidateQueries,
  }
}

describe('applyIssueBoardEvent', () => {
  it('refetches the board and each changed issue attachment list on issue:changed', () => {
    const { client, invalidateQueries } = fakeClient()
    applyIssueBoardEvent(client, 'b1', 'issue:changed', ['i1', 'i2'])
    expect(invalidateQueries.mock.calls.map((c) => c[0].queryKey)).toEqual([
      ['issue-board', 'b1'],
      ['issue-attachments', 'i1'],
      ['issue-attachments', 'i2'],
    ])
  })

  it('refetches only the board on board:changed', () => {
    const { client, invalidateQueries } = fakeClient()
    applyIssueBoardEvent(client, 'b1', 'board:changed')
    expect(invalidateQueries.mock.calls.map((c) => c[0].queryKey)).toEqual([
      ['issue-board', 'b1'],
    ])
  })
})

describe('useIssueBoardSync: a server_error cut or refused handshake is retried', () => {
  beforeEach(() => {
    handlers.clear()
    vi.clearAllMocks()
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())

  it('reconnects after a SERVER_ERROR handshake, with backoff', () => {
    renderHook(() => useIssueBoardSync('b1'))
    handlers.get('connect_error')!(new Error('SERVER_ERROR'))
    expect(mockSocket.connect).not.toHaveBeenCalled()
    vi.advanceTimersByTime(2000)
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)
  })

  it('reconnects after a server_error cut, but not after a cut with no event', () => {
    renderHook(() => useIssueBoardSync('b1'))
    handlers.get('disconnect')!('io server disconnect')
    vi.advanceTimersByTime(60_000)
    expect(mockSocket.connect).not.toHaveBeenCalled()

    handlers.get('server_error')!()
    handlers.get('disconnect')!('io server disconnect')
    vi.advanceTimersByTime(60_000)
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)
  })

  it('forgets a server_error once the socket reconnects, so a later revoke cut is not retried', () => {
    renderHook(() => useIssueBoardSync('b1'))
    handlers.get('server_error')!()
    handlers.get('disconnect')!('transport close')
    handlers.get('connect')!()
    handlers.get('disconnect')!('io server disconnect')
    vi.advanceTimersByTime(60_000)
    expect(mockSocket.connect).not.toHaveBeenCalled()
  })

  it('keeps retrying past the attempt count, shows a toast, and clears it on connect (R5-4)', () => {
    renderHook(() => useIssueBoardSync('b1'))
    for (let i = 0; i < 6; i++) {
      handlers.get('connect_error')!(new Error('SERVER_ERROR'))
      vi.advanceTimersByTime(60_000)
    }
    expect(mockSocket.connect).toHaveBeenCalledTimes(6)
    expect(toast.warning).not.toHaveBeenCalled()

    for (let i = 0; i < 4; i++) {
      handlers.get('connect_error')!(new Error('SERVER_ERROR'))
      vi.advanceTimersByTime(15_000)
    }
    expect(mockSocket.connect).toHaveBeenCalledTimes(10)
    expect(toast.warning).toHaveBeenCalledTimes(1)

    handlers.get('connect')!()
    handlers.get('connected')!()
    expect(toast.dismiss).toHaveBeenCalled()
  })

  it('a connect that the server cuts with server_error keeps the backoff (admission failure)', () => {
    renderHook(() => useIssueBoardSync('b1'))
    for (let i = 0; i < 7; i++) {
      handlers.get('connect')!()
      handlers.get('server_error')!()
      handlers.get('disconnect')!('io server disconnect')
      vi.advanceTimersByTime(60_000)
    }
    expect(toast.warning).toHaveBeenCalledTimes(1)
    expect(toast.dismiss).not.toHaveBeenCalledWith('issue-board-live-updates')
  })

  it('retries at once on online, and not for a session that ended', () => {
    renderHook(() => useIssueBoardSync('b1'))
    handlers.get('connect_error')!(new Error('SERVER_ERROR'))
    window.dispatchEvent(new Event('online'))
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)

    handlers.get('connect_error')!(new Error('UNAUTHORIZED'))
    window.dispatchEvent(new Event('online'))
    vi.advanceTimersByTime(60_000)
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)
  })

  it('a denial after a server_error retry cancels the retry: a tab focus no longer reconnects (R6-1)', () => {
    renderHook(() => useIssueBoardSync('b1'))
    handlers.get('connect_error')!(new Error('SERVER_ERROR'))
    vi.advanceTimersByTime(2000)
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)

    handlers.get('connect')!()
    handlers.get('disconnect')!('io server disconnect')
    window.dispatchEvent(new Event('online'))
    document.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(60_000)
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)
  })

  it('a transport close does not cancel an armed retry', () => {
    renderHook(() => useIssueBoardSync('b1'))
    handlers.get('connect_error')!(new Error('SERVER_ERROR'))
    handlers.get('disconnect')!('transport close')
    vi.advanceTimersByTime(2000)
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)
  })

  it('does not retry an UNAUTHORIZED handshake, and stops retrying on unmount', () => {
    const { unmount } = renderHook(() => useIssueBoardSync('b1'))
    handlers.get('connect_error')!(new Error('UNAUTHORIZED'))
    vi.advanceTimersByTime(60_000)
    expect(mockSocket.connect).not.toHaveBeenCalled()

    handlers.get('connect_error')!(new Error('SERVER_ERROR'))
    unmount()
    vi.advanceTimersByTime(60_000)
    expect(mockSocket.connect).not.toHaveBeenCalled()
  })
})
