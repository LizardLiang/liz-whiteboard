// @vitest-environment node
// The real whiteboard connection handler over a real socket.io server: when the
// server fails AFTER admission (the session row cannot be written), the client
// is told server_error so it retries, instead of staying disconnected until a
// reload.
import { createServer } from 'node:http'
import { io as connect } from 'socket.io-client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AddressInfo } from 'node:net'
import type * as CollaborationData from '@/data/collaboration'
import type * as SocketHandshake from '@/lib/auth/socket-handshake'
import type * as SocketGuard from '@/lib/auth/socket-guard'
import { SERVER_ERROR_EVENT } from '@/lib/socket-protocol'

vi.mock('@/data/collaboration', async (importOriginal) => ({
  ...(await importOriginal<typeof CollaborationData>()),
  createCollaborationSession: vi.fn(async () => {
    throw new Error('database is locked')
  }),
}))

vi.mock('@/lib/auth/socket-handshake', async (importOriginal) => ({
  ...(await importOriginal<typeof SocketHandshake>()),
  authenticateSocketHandshake: (
    socket: { data: Record<string, unknown> },
    next: () => void,
  ) => {
    socket.data.userId = 'user-1'
    socket.data.sessionExpiresAt = Date.now() + 60_000
    next()
  },
}))

vi.mock('@/lib/auth/socket-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof SocketGuard>()),
  admitSocket: vi.fn(async () => true),
}))

vi.mock('@/lib/issue-attachments/sweep', () => ({
  startAttachmentSweep: vi.fn(),
}))

const open: Array<() => void> = []
afterEach(() => {
  while (open.length) open.pop()!()
})

describe('whiteboard connection: setup fails after admission', () => {
  it('tells the client server_error so it retries', async () => {
    const { initializeSocketIO } = await import('./collaboration')
    const httpServer = createServer()
    await new Promise<void>((resolve) => httpServer.listen(0, resolve))
    const io = initializeSocketIO(httpServer)
    open.push(() => {
      void io.close()
      httpServer.close()
    })
    const port = (httpServer.address() as AddressInfo).port

    const client = connect(
      `http://127.0.0.1:${port}/whiteboard/11111111-1111-4111-8111-111111111111`,
      { reconnection: false, transports: ['websocket'] },
    )
    open.push(() => client.close())

    const events: Array<string> = []
    client.onAny((name) => events.push(name))
    const reason = await new Promise<string>((resolve) =>
      client.on('disconnect', resolve),
    )

    expect(reason).toBe('io server disconnect')
    expect(events).toContain(SERVER_ERROR_EVENT)
  })
})
