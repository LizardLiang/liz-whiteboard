// @vitest-environment node
// src/lib/issue-board/handlers-error.test.ts

import { afterEach, describe, expect, it, vi } from 'vitest'
import { setupIssueNamespace } from './handlers'
import type { Server as SocketIOServer } from 'socket.io'

vi.mock('@/lib/auth/require-role', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  issueBoardProjectIfRole: vi.fn(() => Promise.reject(new Error('db down'))),
}))

afterEach(() => {
  vi.restoreAllMocks()
})

describe('the /issues namespace connection handler', () => {
  it('disconnects the socket instead of rejecting when admission throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let onConnection: (socket: unknown) => Promise<void> = async () => {}
    const namespace = {
      use: vi.fn(),
      on: vi.fn((_event: string, handler: typeof onConnection) => {
        onConnection = handler
      }),
    }
    setupIssueNamespace({ of: () => namespace } as unknown as SocketIOServer)
    const socket = {
      nsp: { name: '/issues/3f2b8c1e-7a4d-4e9b-9c55-0a1b2c3d4e5f' },
      data: { userId: 'u1', sessionExpiresAt: Date.now() + 60_000 },
      on: vi.fn(),
      join: vi.fn(),
      emit: vi.fn(),
      disconnect: vi.fn(),
    }

    await expect(onConnection(socket)).resolves.toBeUndefined()
    expect(socket.disconnect).toHaveBeenCalledWith(true)
  })
})
