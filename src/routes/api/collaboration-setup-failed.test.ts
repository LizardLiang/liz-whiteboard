// @vitest-environment node
// The real whiteboard connection handler over a real socket.io server: when the
// server fails AFTER admission (the session row cannot be written), the client
// is told server_error so it retries, instead of staying disconnected until a
// reload; and the session row written before that failure does not outlive the
// socket.
import { createServer } from 'node:http'
import { io as connect } from 'socket.io-client'
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import type { AddressInfo } from 'node:net'
import type * as CollaborationData from '@/data/collaboration'
import type * as SocketHandshake from '@/lib/auth/socket-handshake'
import type * as SocketGuard from '@/lib/auth/socket-guard'
import {
  createCollaborationSession,
  deleteCollaborationSession,
  findActiveCollaborators,
} from '@/data/collaboration'
import { SERVER_ERROR_EVENT } from '@/lib/socket-protocol'

vi.mock('@/data/collaboration', async (importOriginal) => ({
  ...(await importOriginal<typeof CollaborationData>()),
  createCollaborationSession: vi.fn(async () => {
    throw new Error('database is locked')
  }),
  findActiveCollaborators: vi.fn(),
  deleteCollaborationSession: vi.fn(async () => undefined),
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
const closeServer: Array<() => void> = []
afterEach(() => {
  while (open.length) open.pop()!()
  vi.clearAllMocks()
})
afterAll(() => {
  while (closeServer.length) closeServer.pop()!()
})

// initializeSocketIO keeps one server per process, so every test shares one.
let port = 0
beforeAll(async () => {
  const { initializeSocketIO } = await import('./collaboration')
  const httpServer = createServer()
  await new Promise<void>((resolve) => httpServer.listen(0, resolve))
  const io = initializeSocketIO(httpServer)
  port = (httpServer.address() as AddressInfo).port
  closeServer.push(() => {
    void io.close()
    httpServer.close()
  })
})

function connectToBoard(): {
  events: Array<string>
  closed: Promise<string>
} {
  const client = connect(
    `http://127.0.0.1:${port}/whiteboard/11111111-1111-4111-8111-111111111111`,
    { reconnection: false, transports: ['websocket'] },
  )
  open.push(() => client.close())

  const events: Array<string> = []
  client.onAny((name) => events.push(name))
  const closed = new Promise<string>((resolve) =>
    client.on('disconnect', resolve),
  )
  return { events, closed }
}
describe('whiteboard connection: setup fails after admission', () => {
  it('tells the client server_error so it retries', async () => {
    const { events, closed } = connectToBoard()

    expect(await closed).toBe('io server disconnect')
    expect(events).toContain(SERVER_ERROR_EVENT)
  })

  it('removes the session row when a later step of the setup throws (T-12)', async () => {
    vi.mocked(createCollaborationSession).mockResolvedValueOnce({
      id: 'session-1',
    } as never)
    vi.mocked(findActiveCollaborators).mockRejectedValueOnce(
      new Error('database is locked'),
    )
    const { events, closed } = connectToBoard()

    expect(await closed).toBe('io server disconnect')
    expect(events).toContain(SERVER_ERROR_EVENT)
    await vi.waitFor(() =>
      expect(deleteCollaborationSession).toHaveBeenCalledTimes(1),
    )
  })
})
