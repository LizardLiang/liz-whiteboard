// @vitest-environment node
// The 60 s recheck and the single admission point, driven with fake sockets
// over the real in-memory database.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createProjectMember } from '@/data/permission'
import { db } from '@/db'
import { RoleLookupFailedError } from '@/lib/auth/require-role'
import {
  admitSocket,
  recheckTrackedSockets,
  trackSocket,
} from '@/lib/auth/socket-guard'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'

function fakeSocket(data: Record<string, unknown>) {
  const listeners: Array<() => void> = []
  const emitted: Array<string> = []
  const socket = {
    connected: true,
    data,
    emitted,
    disconnected: false,
    disconnect() {
      socket.disconnected = true
      socket.connected = false
      for (const l of listeners) l()
    },
    emit(event: string) {
      emitted.push(event)
    },
    on(_event: 'disconnect', listener: () => void) {
      listeners.push(listener)
    },
  }
  return socket
}

beforeEach(() => {
  resetDb()
  // a previous test's sockets must not leak into this tick
  globalThis.__lizGuardedSockets?.clear()
})

describe('recheckTrackedSockets', () => {
  it('cuts a collab-JWT socket whose token has expired', async () => {
    const owner = makeUser()
    const project = makeProject({ ownerId: owner.id })
    const viewer = makeUser()
    await createProjectMember({
      projectId: project.id,
      userId: viewer.id,
      role: 'VIEWER',
    })
    const socket = fakeSocket({
      userId: viewer.id,
      sessionId: '',
      sessionExpiresAt: Date.now() - 600_000,
      projectId: project.id,
    })
    trackSocket(socket)

    expect(await recheckTrackedSockets()).toBe(1)
    expect(socket.disconnected).toBe(true)
    expect(socket.emitted).toContain('session_expired')
  })

  it('keeps a collab-JWT socket whose token is still valid', async () => {
    const owner = makeUser()
    const project = makeProject({ ownerId: owner.id })
    const viewer = makeUser()
    await createProjectMember({
      projectId: project.id,
      userId: viewer.id,
      role: 'VIEWER',
    })
    const socket = fakeSocket({
      userId: viewer.id,
      sessionId: '',
      sessionExpiresAt: Date.now() + 60_000,
      projectId: project.id,
    })
    trackSocket(socket)

    expect(await recheckTrackedSockets()).toBe(0)
    expect(socket.disconnected).toBe(false)
  })

  it('cuts the socket when the session lookup keeps failing (fail closed)', async () => {
    const owner = makeUser()
    const project = makeProject({ ownerId: owner.id })
    const socket = fakeSocket({
      userId: owner.id,
      sessionId: 'some-session',
      sessionExpiresAt: Date.now() + 60_000,
      projectId: project.id,
    })
    trackSocket(socket)
    const prepare = vi.spyOn(db, 'prepare').mockImplementation(() => {
      throw new Error('database is locked')
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await recheckTrackedSockets()).toBe(1)
    } finally {
      prepare.mockRestore()
      log.mockRestore()
    }
    expect(socket.disconnected).toBe(true)
    // the session may be fine: the client must reconnect, not show the sign-in modal
    expect(socket.emitted).toContain('server_error')
    expect(socket.emitted).not.toContain('session_expired')
  })

  it('cuts with server_error, not session_expired, when the role lookup keeps failing', async () => {
    const owner = makeUser()
    const project = makeProject({ ownerId: owner.id })
    const socket = fakeSocket({
      userId: owner.id,
      sessionId: '',
      sessionExpiresAt: Date.now() + 60_000,
      projectId: project.id,
    })
    trackSocket(socket)
    const prepare = vi.spyOn(db, 'prepare').mockImplementation(() => {
      throw new Error('database is locked')
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await recheckTrackedSockets()).toBe(1)
    } finally {
      prepare.mockRestore()
      log.mockRestore()
    }
    expect(socket.emitted).toEqual(['server_error'])
  })

  it('cuts a socket whose session row is gone with session_expired', async () => {
    const owner = makeUser()
    const project = makeProject({ ownerId: owner.id })
    const socket = fakeSocket({
      userId: owner.id,
      sessionId: 'deleted-session',
      sessionExpiresAt: Date.now() + 60_000,
      projectId: project.id,
    })
    trackSocket(socket)
    expect(await recheckTrackedSockets()).toBe(1)
    expect(socket.emitted).toEqual(['session_expired'])
  })

  it('does not overlap: a tick during a running tick returns at once', async () => {
    const owner = makeUser()
    const project = makeProject({ ownerId: owner.id })
    for (let i = 0; i < 3; i++) {
      trackSocket(
        fakeSocket({
          userId: owner.id,
          sessionId: '',
          sessionExpiresAt: Date.now() + 60_000,
          projectId: project.id,
        }),
      )
    }
    const first = recheckTrackedSockets()
    expect(await recheckTrackedSockets()).toBe(0)
    await first
  })

  it('looks each (user, project) role up once per tick', async () => {
    const owner = makeUser()
    const project = makeProject({ ownerId: owner.id })
    for (let i = 0; i < 5; i++) {
      trackSocket(
        fakeSocket({
          userId: owner.id,
          sessionId: '',
          sessionExpiresAt: Date.now() + 60_000,
          projectId: project.id,
        }),
      )
    }
    const prepare = vi.spyOn(db, 'prepare')
    await recheckTrackedSockets()
    const roleQueries = prepare.mock.calls.filter(([sql]) =>
      String(sql).includes('"ProjectMember"'),
    )
    prepare.mockRestore()
    expect(roleQueries.length).toBeLessThanOrEqual(1)
  })
})

describe('admitSocket', () => {
  it('refuses a socket that is already expired, without authorising', async () => {
    const socket = fakeSocket({ userId: 'u', sessionExpiresAt: Date.now() - 1 })
    const authorize = vi.fn(() => Promise.resolve('p'))
    expect(await admitSocket(socket, authorize)).toBeNull()
    expect(authorize).not.toHaveBeenCalled()
    expect(socket.disconnected).toBe(true)
  })

  it('disconnects when authorisation yields no project', async () => {
    const socket = fakeSocket({
      userId: 'u',
      sessionExpiresAt: Date.now() + 1e5,
    })
    expect(await admitSocket(socket, () => Promise.resolve(null))).toBeNull()
    expect(socket.disconnected).toBe(true)
  })

  it('cuts with server_error, not FORBIDDEN, when the role lookup threw (P-6)', async () => {
    const socket = fakeSocket({
      userId: 'u',
      sessionExpiresAt: Date.now() + 1e5,
    })
    const result = await admitSocket(socket, () =>
      Promise.reject(new RoleLookupFailedError()),
    )
    expect(result).toBeNull()
    expect(socket.emitted).toEqual(['server_error'])
    expect(socket.disconnected).toBe(true)
    expect(globalThis.__lizGuardedSockets?.has(socket)).toBeFalsy()
  })

  it('lets any other authorisation error through', async () => {
    const socket = fakeSocket({
      userId: 'u',
      sessionExpiresAt: Date.now() + 1e5,
    })
    await expect(
      admitSocket(socket, () => Promise.reject(new Error('boom'))),
    ).rejects.toThrow('boom')
  })

  it('binds the project and tracks the socket on success', async () => {
    const socket = fakeSocket({
      userId: 'u',
      sessionExpiresAt: Date.now() + 1e5,
    })
    expect(await admitSocket(socket, () => Promise.resolve('proj-1'))).toBe(
      'proj-1',
    )
    expect(socket.data.projectId).toBe('proj-1')
    expect(globalThis.__lizGuardedSockets?.has(socket)).toBe(true)
  })
})
