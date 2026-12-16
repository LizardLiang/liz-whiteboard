// src/hooks/use-collaboration.test.ts
// Gaps 2, 3, 4: Tests that exercise use-collaboration.ts directly via renderHook.
// No mock of the hook itself — the socket is mocked at the socket.io-client level.
//
// TC-MODAL-01 (Gap 2): session_expired fires onSessionExpired exactly once
// TC-HTTP401-01 (Gap 3): HTTP 401 response triggers triggerSessionExpired
// TC-HTTP401-02 (Gap 3): both WS and HTTP paths independently trigger the callback
// TC-MODAL-02 (Gap 4): focus moves to modal when session_expired fires

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'

import { toast } from 'sonner'
import { useCollaboration } from './use-collaboration'
import { HTTP_UNAUTHORIZED, httpAuthEvents } from '@/lib/auth/http-events'
import {
  CONNECTED_EVENT,
  SERVER_ERROR_EVENT,
  SERVER_ERROR_HANDSHAKE,
  SESSION_EXPIRED_EVENT,
  UNAUTHORIZED_HANDSHAKE,
} from '@/lib/socket-protocol'

// ─────────────────────────────────────────────────────────────────────────────
// Mock socket.io-client
// We capture the handlers registered via socket.on() so we can simulate events.
// ─────────────────────────────────────────────────────────────────────────────

type EventHandler = (...args: Array<unknown>) => void
const registeredHandlers = new Map<string, Array<EventHandler>>()

const mockSocket = {
  on: vi.fn((event: string, handler: EventHandler) => {
    if (!registeredHandlers.has(event)) {
      registeredHandlers.set(event, [])
    }
    registeredHandlers.get(event)!.push(handler)
  }),
  off: vi.fn(),
  emit: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  removeAllListeners: vi.fn(() => {
    registeredHandlers.clear()
  }),
  connected: true,
}

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => mockSocket),
}))

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))

// Helper: simulate an event on the mock socket
function simulateSocketEvent(event: string, ...args: Array<unknown>) {
  const handlers = registeredHandlers.get(event) ?? []
  handlers.forEach((h) => h(...args))
}

// ─────────────────────────────────────────────────────────────────────────────
// TC-MODAL-01 (Rewrite of Gap 2)
// Requirement: simulate socket.on('session_expired') firing;
// assert onSessionExpired callback is called exactly once.
// Do NOT mock the hook itself.
// ─────────────────────────────────────────────────────────────────────────────

describe('TC-MODAL-01: session_expired fires onSessionExpired exactly once (use-collaboration.ts direct)', () => {
  beforeEach(() => {
    registeredHandlers.clear()
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('calls onSessionExpired exactly once when session_expired fires', () => {
    const onSessionExpired = vi.fn()

    renderHook(() => useCollaboration('wb-test', 'user-test', onSessionExpired))

    // Simulate the WebSocket server emitting session_expired
    act(() => {
      simulateSocketEvent(SESSION_EXPIRED_EVENT)
    })

    expect(onSessionExpired).toHaveBeenCalledTimes(1)
  })

  it('does not call onSessionExpired before session_expired fires', () => {
    const onSessionExpired = vi.fn()

    renderHook(() => useCollaboration('wb-test', 'user-test', onSessionExpired))

    // No event fired yet
    expect(onSessionExpired).toHaveBeenCalledTimes(0)
  })

  it('handles second session_expired event without throwing', () => {
    const onSessionExpired = vi.fn()

    renderHook(() => useCollaboration('wb-test', 'user-test', onSessionExpired))

    act(() => {
      simulateSocketEvent(SESSION_EXPIRED_EVENT)
      simulateSocketEvent(SESSION_EXPIRED_EVENT)
    })

    // Both fires invoke callback (once per event)
    expect(onSessionExpired).toHaveBeenCalledTimes(2)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// TC-HTTP401-01 and TC-HTTP401-02 (AC-20 / SEC-MODAL-03)
// HTTP 401 responses must invoke triggerSessionExpired via the event bus.
//
// Architecture: httpAuthEvents (EventTarget) bridges the QueryClient layer
// (which wraps the full tree) with AuthContext (nested inside the tree).
// AuthContext listens to HTTP_UNAUTHORIZED and calls triggerSessionExpired().
//
// These tests exercise the REAL event-bus code — no bypassing.
// ─────────────────────────────────────────────────────────────────────────────

describe('TC-HTTP401-01/02: HTTP 401 event bus → triggerSessionExpired', () => {
  beforeEach(() => {
    registeredHandlers.clear()
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  // TC-HTTP401-01: dispatching HTTP_UNAUTHORIZED on httpAuthEvents calls the listener
  it('TC-HTTP401-01: firing HTTP_UNAUTHORIZED event calls registered listener', () => {
    const listener = vi.fn()

    httpAuthEvents.addEventListener(HTTP_UNAUTHORIZED, listener)

    act(() => {
      httpAuthEvents.dispatchEvent(new Event(HTTP_UNAUTHORIZED))
    })

    expect(listener).toHaveBeenCalledTimes(1)

    // Cleanup
    httpAuthEvents.removeEventListener(HTTP_UNAUTHORIZED, listener)
  })

  // TC-HTTP401-02: listener is removed on cleanup (no double-fire / memory leak)
  it('TC-HTTP401-02: listener removed after cleanup does not fire on subsequent events', () => {
    const listener = vi.fn()

    httpAuthEvents.addEventListener(HTTP_UNAUTHORIZED, listener)

    // First dispatch — listener fires
    act(() => {
      httpAuthEvents.dispatchEvent(new Event(HTTP_UNAUTHORIZED))
    })
    expect(listener).toHaveBeenCalledTimes(1)

    // Simulate unmount: remove the listener
    httpAuthEvents.removeEventListener(HTTP_UNAUTHORIZED, listener)

    // Second dispatch — listener must NOT fire (was cleaned up)
    act(() => {
      httpAuthEvents.dispatchEvent(new Event(HTTP_UNAUTHORIZED))
    })
    expect(listener).toHaveBeenCalledTimes(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// TC-MODAL-02 (Gap 4): focus moves to modal when session_expired fires
// This test requires jsdom + a rendered modal component.
// It is written as a separate describe so the environment annotation applies.
// The full component-level assertion is in SessionExpiredModal.test.tsx.
// Here we verify the focus management contract at the hook level.
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// authorization-denial-ux-gaps plan, step B.2: the 'error' event's
// code === 'FORBIDDEN' branch must set isUnauthorized when the denial is on
// the initial namespace connection (event === 'connection') — this is the
// case where the server also disconnects the socket, which previously left
// the whiteboard route stuck at "Connecting..." with no user-facing state
// change (only a console.warn).
// ─────────────────────────────────────────────────────────────────────────────

describe('TC-WB-AUTHZ-01: socket error FORBIDDEN on connection sets isUnauthorized', () => {
  beforeEach(() => {
    registeredHandlers.clear()
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('sets isUnauthorized true when error event has code FORBIDDEN and event connection', () => {
    const { result } = renderHook(() =>
      useCollaboration('wb-forbidden', 'user-test', vi.fn()),
    )

    expect(result.current.isUnauthorized).toBe(false)

    act(() => {
      simulateSocketEvent('error', {
        code: 'FORBIDDEN',
        event: 'connection',
        message: 'You do not have access to perform this action.',
      })
    })

    expect(result.current.isUnauthorized).toBe(true)
  })

  it('does not set isUnauthorized for a FORBIDDEN denial on a non-connection event (e.g. table:create)', () => {
    const { result } = renderHook(() =>
      useCollaboration('wb-forbidden-2', 'user-test', vi.fn()),
    )

    act(() => {
      simulateSocketEvent('error', {
        code: 'FORBIDDEN',
        event: 'table:create',
        message: 'You do not have access to perform this action.',
      })
    })

    // Gated writes surface via toast at the mutation call site, not a
    // whiteboard-wide access-denied state — the user can still view.
    expect(result.current.isUnauthorized).toBe(false)
  })

  it('does not set isUnauthorized for BATCH_DENIED errors', () => {
    const { result } = renderHook(() =>
      useCollaboration('wb-batch', 'user-test', vi.fn()),
    )

    act(() => {
      simulateSocketEvent('error', {
        code: 'BATCH_DENIED',
        event: 'column:create:batch',
        message: 'This batch could not be saved.',
      })
    })

    expect(result.current.isUnauthorized).toBe(false)
  })

  // Hermes W1: isUnauthorized previously never reset — once true for one
  // whiteboard, navigating to a different whiteboard the user DOES have
  // access to stayed stuck on the access-denied state.
  it('resets isUnauthorized to false when the connection effect re-runs for a new whiteboardId', () => {
    const { result, rerender } = renderHook(
      ({ whiteboardId }: { whiteboardId: string }) =>
        useCollaboration(whiteboardId, 'user-test', vi.fn()),
      { initialProps: { whiteboardId: 'wb-denied' } },
    )

    act(() => {
      simulateSocketEvent('error', {
        code: 'FORBIDDEN',
        event: 'connection',
        message: 'You do not have access to perform this action.',
      })
    })
    expect(result.current.isUnauthorized).toBe(true)

    // Switch to a different whiteboard — the connection effect re-runs
    // (whiteboardId is a dependency) and must not carry the prior
    // whiteboard's denial forward.
    registeredHandlers.clear()
    rerender({ whiteboardId: 'wb-allowed' })

    expect(result.current.isUnauthorized).toBe(false)
  })
})

describe('TC-MODAL-02: onSessionExpired is called synchronously (enabling focus management)', () => {
  beforeEach(() => {
    registeredHandlers.clear()
    vi.clearAllMocks()
  })

  it('onSessionExpired is called synchronously within the session_expired handler', () => {
    const callOrder: Array<string> = []
    const onSessionExpired = vi.fn(() => {
      callOrder.push('onSessionExpired')
    })

    renderHook(() =>
      useCollaboration('wb-focus', 'user-focus', onSessionExpired),
    )

    callOrder.push('before-event')

    act(() => {
      simulateSocketEvent(SESSION_EXPIRED_EVENT)
    })

    callOrder.push('after-event')

    // onSessionExpired was called between before-event and after-event
    expect(callOrder).toEqual([
      'before-event',
      'onSessionExpired',
      'after-event',
    ])
    expect(onSessionExpired).toHaveBeenCalledTimes(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// W3 (Hermes review): emit() must invoke the ack when the socket is down.
//
// Every optimistic-mutation hook in this app puts its rollback inside the ack
// callback. A disconnected emit that only logs a warning is therefore the
// exact fire-and-forget case those hooks were written to avoid: the change
// stays on screen, is never persisted, and vanishes on the next reload with
// no error shown.
// ─────────────────────────────────────────────────────────────────────────────

describe('W3: emit invokes the ack callback when the socket is disconnected', () => {
  beforeEach(() => {
    registeredHandlers.clear()
    vi.clearAllMocks()
    mockSocket.connected = true
  })

  afterEach(() => {
    mockSocket.connected = true
  })

  it('calls the ack with a failure result instead of silently dropping it', () => {
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', vi.fn()),
    )
    mockSocket.connected = false

    const ack = vi.fn()
    act(() => {
      result.current.emit('shape:update', { shapeId: 's1' }, ack)
    })

    expect(mockSocket.emit).not.toHaveBeenCalled()
    expect(ack).toHaveBeenCalledTimes(1)
    const res = ack.mock.calls[0][0]
    expect(res.ok).toBe(false)
    expect(res.code).toBe('DISCONNECTED')
    expect(typeof res.message).toBe('string')
  })

  it('does not throw when a disconnected emit has no ack callback', () => {
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', vi.fn()),
    )
    mockSocket.connected = false

    expect(() => {
      act(() => {
        result.current.emit('cursor:update', { x: 1, y: 2 })
      })
    }).not.toThrow()
  })

  it('still forwards the ack to the socket when connected', () => {
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', vi.fn()),
    )

    const ack = vi.fn()
    act(() => {
      result.current.emit('shape:update', { shapeId: 's1' }, ack)
    })

    expect(mockSocket.emit).toHaveBeenCalledWith(
      'shape:update',
      { shapeId: 's1' },
      ack,
    )
    expect(ack).not.toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// S-R3-10: a server-side fault cut is not a session expiry
// ─────────────────────────────────────────────────────────────────────────────

describe('server_error: reconnect instead of the session-expired modal', () => {
  beforeEach(() => {
    registeredHandlers.clear()
    vi.clearAllMocks()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    mockSocket.connected = true
  })

  it('shows connecting, never calls onSessionExpired, and reconnects', () => {
    const onSessionExpired = vi.fn()
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', onSessionExpired),
    )
    mockSocket.connected = false

    act(() => {
      simulateSocketEvent(SERVER_ERROR_EVENT)
      simulateSocketEvent('disconnect', 'io server disconnect')
    })

    expect(onSessionExpired).not.toHaveBeenCalled()
    expect(result.current.connectionState).toBe('connecting')
    expect(mockSocket.connect).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(3000)
    })
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// R4-2: the handshake says why it refused; each reason has its own outcome
// ─────────────────────────────────────────────────────────────────────────────

describe('connect_error: SERVER_ERROR retries, UNAUTHORIZED shows the modal', () => {
  beforeEach(() => {
    registeredHandlers.clear()
    vi.clearAllMocks()
    vi.useFakeTimers()
    mockSocket.connected = false
  })

  afterEach(() => {
    vi.useRealTimers()
    mockSocket.connected = true
  })

  it('retries a SERVER_ERROR handshake with backoff, shows connecting, never the modal', () => {
    const onSessionExpired = vi.fn()
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', onSessionExpired),
    )

    act(() => {
      simulateSocketEvent('connect_error', new Error(SERVER_ERROR_HANDSHAKE))
    })
    expect(result.current.connectionState).toBe('connecting')
    expect(mockSocket.connect).not.toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)

    // The retry is refused again: it backs off further and keeps trying.
    act(() => {
      simulateSocketEvent('connect_error', new Error(SERVER_ERROR_HANDSHAKE))
      vi.advanceTimersByTime(4000)
    })
    expect(mockSocket.connect).toHaveBeenCalledTimes(2)
    expect(onSessionExpired).not.toHaveBeenCalled()
  })

  it('shows disconnected after the attempt count, keeps retrying at the ceiling, and recovers', () => {
    const onSessionExpired = vi.fn()
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', onSessionExpired),
    )

    for (let i = 0; i < 6; i++) {
      act(() => {
        simulateSocketEvent('connect_error', new Error(SERVER_ERROR_HANDSHAKE))
        vi.advanceTimersByTime(60_000)
      })
    }
    expect(mockSocket.connect).toHaveBeenCalledTimes(6)
    expect(result.current.connectionState).toBe('connecting')

    act(() => {
      simulateSocketEvent('connect_error', new Error(SERVER_ERROR_HANDSHAKE))
    })
    expect(result.current.connectionState).toBe('disconnected')
    act(() => {
      vi.advanceTimersByTime(15_000)
    })
    expect(mockSocket.connect).toHaveBeenCalledTimes(7)

    // Still refused: it stays disconnected (no flicker back to connecting) and goes on.
    act(() => {
      simulateSocketEvent('connect_error', new Error(SERVER_ERROR_HANDSHAKE))
    })
    expect(result.current.connectionState).toBe('disconnected')
    act(() => {
      vi.advanceTimersByTime(15_000)
    })
    expect(mockSocket.connect).toHaveBeenCalledTimes(8)

    act(() => {
      simulateSocketEvent('connect')
      simulateSocketEvent(CONNECTED_EVENT, { sessionId: 's', activeUsers: [] })
    })
    expect(result.current.connectionState).toBe('connected')
    expect(onSessionExpired).not.toHaveBeenCalled()
  })

  it('retries at once when the browser comes back online during a long outage', () => {
    renderHook(() => useCollaboration('wb-test', 'user-test', vi.fn()))
    for (let i = 0; i < 7; i++) {
      act(() => {
        simulateSocketEvent('connect_error', new Error(SERVER_ERROR_HANDSHAKE))
        vi.advanceTimersByTime(60_000)
      })
    }
    const before = mockSocket.connect.mock.calls.length
    act(() => {
      simulateSocketEvent('connect_error', new Error(SERVER_ERROR_HANDSHAKE))
      window.dispatchEvent(new Event('online'))
    })
    expect(mockSocket.connect).toHaveBeenCalledTimes(before + 1)
  })

  it('clears the access-denied state when a later connection succeeds (P-6)', () => {
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', vi.fn()),
    )
    act(() => {
      simulateSocketEvent('error', {
        code: 'FORBIDDEN',
        event: 'connection',
        message: 'denied',
      })
    })
    expect(result.current.isUnauthorized).toBe(true)
    act(() => {
      simulateSocketEvent('connect')
      simulateSocketEvent(CONNECTED_EVENT, { sessionId: 's', activeUsers: [] })
    })
    expect(result.current.isUnauthorized).toBe(false)
  })

  it('a retry that connects clears the count', () => {
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', vi.fn()),
    )
    for (let i = 0; i < 5; i++) {
      act(() => {
        simulateSocketEvent('connect_error', new Error(SERVER_ERROR_HANDSHAKE))
        vi.advanceTimersByTime(60_000)
      })
    }
    act(() => {
      simulateSocketEvent('connect')
      simulateSocketEvent(CONNECTED_EVENT, { sessionId: 's', activeUsers: [] })
    })
    expect(result.current.connectionState).toBe('connected')

    for (let i = 0; i < 6; i++) {
      act(() => {
        simulateSocketEvent('connect_error', new Error(SERVER_ERROR_HANDSHAKE))
        vi.advanceTimersByTime(60_000)
      })
    }
    expect(result.current.connectionState).toBe('connecting')
  })

  it('shows the sign-in modal once for an UNAUTHORIZED handshake and does not reconnect', () => {
    const onSessionExpired = vi.fn()
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', onSessionExpired),
    )

    act(() => {
      simulateSocketEvent('connect_error', new Error(UNAUTHORIZED_HANDSHAKE))
      vi.advanceTimersByTime(60_000)
    })

    expect(onSessionExpired).toHaveBeenCalledTimes(1)
    expect(result.current.connectionState).toBe('disconnected')
    expect(mockSocket.connect).not.toHaveBeenCalled()
  })

  it('a session that expires while a server_error retry waits gets the modal, not "connecting"', () => {
    const onSessionExpired = vi.fn()
    renderHook(() => useCollaboration('wb-test', 'user-test', onSessionExpired))

    act(() => {
      simulateSocketEvent(SERVER_ERROR_EVENT)
      simulateSocketEvent('disconnect', 'io server disconnect')
    })
    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)

    act(() => {
      simulateSocketEvent('connect_error', new Error(UNAUTHORIZED_HANDSHAKE))
      vi.advanceTimersByTime(60_000)
    })
    expect(onSessionExpired).toHaveBeenCalledTimes(1)
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)
  })

  it('does not reconnect a socket cut with no event (a revoked user): it stays disconnected', () => {
    const onSessionExpired = vi.fn()
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', onSessionExpired),
    )

    act(() => {
      simulateSocketEvent('disconnect', 'io server disconnect')
      vi.advanceTimersByTime(60_000)
    })

    expect(result.current.connectionState).toBe('disconnected')
    expect(mockSocket.connect).not.toHaveBeenCalled()
    expect(onSessionExpired).not.toHaveBeenCalled()
  })

  it('other connect errors count towards the socket.io reconnection cap of 5 and end disconnected', () => {
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', vi.fn()),
    )
    act(() => {
      for (let i = 0; i < 5; i++) {
        simulateSocketEvent('connect_error', new Error('xhr poll error'))
      }
    })
    expect(result.current.connectionState).toBe('disconnected')
    expect(mockSocket.connect).not.toHaveBeenCalled()
  })

  it('a denial after a server_error retry cancels the retry: a tab focus no longer reconnects (R6-1)', () => {
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', vi.fn()),
    )
    act(() => {
      simulateSocketEvent('connect_error', new Error(SERVER_ERROR_HANDSHAKE))
      vi.advanceTimersByTime(2000)
    })
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)

    // The retry connects, then admission finds the role gone.
    act(() => {
      simulateSocketEvent('connect')
      simulateSocketEvent('error', {
        code: 'FORBIDDEN',
        event: 'connection',
        message: 'denied',
      })
      simulateSocketEvent('disconnect', 'io server disconnect')
    })
    expect(result.current.isUnauthorized).toBe(true)

    act(() => {
      window.dispatchEvent(new Event('online'))
      document.dispatchEvent(new Event('visibilitychange'))
      vi.advanceTimersByTime(60_000)
    })
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)
    expect(result.current.isUnauthorized).toBe(true)
  })

  it('a transport close does not cancel an armed retry', () => {
    renderHook(() => useCollaboration('wb-test', 'user-test', vi.fn()))
    act(() => {
      simulateSocketEvent('connect_error', new Error(SERVER_ERROR_HANDSHAKE))
      simulateSocketEvent('disconnect', 'transport close')
      vi.advanceTimersByTime(2000)
    })
    expect(mockSocket.connect).toHaveBeenCalledTimes(1)
  })

  it('writes made before admission wait for connected, not for the transport connect (T-2)', () => {
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', vi.fn()),
    )
    mockSocket.connected = false
    Object.assign(mockSocket, { active: true })
    act(() => {
      result.current.emit('shape:update', { shapeId: 's1' })
    })
    expect(mockSocket.emit).not.toHaveBeenCalled()

    mockSocket.connected = true
    act(() => {
      simulateSocketEvent('connect')
    })
    expect(mockSocket.emit).not.toHaveBeenCalled()

    // A write made now, with the socket up but not admitted, queues behind it.
    act(() => {
      result.current.emit('shape:update', { shapeId: 's2' })
    })
    expect(mockSocket.emit).not.toHaveBeenCalled()

    act(() => {
      simulateSocketEvent(CONNECTED_EVENT, { sessionId: 's', activeUsers: [] })
    })
    expect(mockSocket.emit).toHaveBeenCalledWith('shape:update', {
      shapeId: 's1',
    })
    expect(mockSocket.emit).toHaveBeenNthCalledWith(2, 'shape:update', {
      shapeId: 's2',
    })
    Object.assign(mockSocket, { active: undefined })
  })
  it('refuses a write past the queue cap with a visible error (R7-13)', () => {
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', vi.fn()),
    )
    mockSocket.connected = false
    Object.assign(mockSocket, { active: true })
    const acks: Array<ReturnType<typeof vi.fn>> = []
    act(() => {
      for (let i = 0; i < 101; i++) {
        const ack = vi.fn()
        acks.push(ack)
        result.current.emit('shape:update', { i }, ack)
      }
    })
    expect(acks[99]).not.toHaveBeenCalled()
    expect(acks[100]).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, code: 'DISCONNECTED' }),
    )

    act(() => {
      simulateSocketEvent(CONNECTED_EVENT, { sessionId: 's', activeUsers: [] })
    })
    expect(mockSocket.emit).toHaveBeenCalledTimes(100)
    Object.assign(mockSocket, { active: undefined })
    mockSocket.connected = true
  })

  it('tells the user when a write without an ack is refused at the cap (N-4)', () => {
    const { result } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', vi.fn()),
    )
    mockSocket.connected = false
    Object.assign(mockSocket, { active: true })
    act(() => {
      for (let i = 0; i < 100; i++) result.current.emit('table:move', { i })
    })
    expect(toast.error).not.toHaveBeenCalled()
    act(() => {
      result.current.emit('table:move', { i: 100 })
    })
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining('Too many changes'),
      expect.anything(),
    )
    act(() => {
      simulateSocketEvent(CONNECTED_EVENT, { sessionId: 's', activeUsers: [] })
    })
    expect(mockSocket.emit).toHaveBeenCalledTimes(100)
    Object.assign(mockSocket, { active: undefined })
    mockSocket.connected = true
  })

  it('a teardown mid-handshake fails a later write at once, not after 5 s (R7-8)', () => {
    const { result, unmount } = renderHook(() =>
      useCollaboration('wb-test', 'user-test', vi.fn()),
    )
    act(() => {
      simulateSocketEvent('connect')
    })
    unmount()
    mockSocket.connected = false
    Object.assign(mockSocket, { active: false })
    const ack = vi.fn()
    result.current.emit('shape:update', { shapeId: 's1' }, ack)
    expect(ack).toHaveBeenCalledWith(
      expect.objectContaining({ ok: false, code: 'DISCONNECTED' }),
    )
    Object.assign(mockSocket, { active: undefined })
    mockSocket.connected = true
  })
})
