// src/lib/issue-board/handlers.test.ts
// The /issues/:boardId namespace and the push events. `io` is null in the dev
// Vite process, so both are driven directly: the namespace with a fake server
// and the real role check against the test database, the emits with a fake
// live server stored where initializeSocketIO stores the real one.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setupIssueNamespace } from './handlers'
import { emitBoardChanged, emitIssueChanged, issueNamespaceName } from './emit'
import { upsertProjectMember } from '@/data/permission'
import { createIssueBoard } from '@/data/issue-board'
import { createIssue } from '@/data/issue'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'
import {
  MAX_SOCKETS_PER_USER,
  _resetUserConnectionsForTests,
  admitUserConnection,
} from '@/lib/socket-rate-limit'

vi.mock('@/lib/auth/socket-handshake', () => ({
  authenticateSocketHandshake: vi.fn(),
  isSocketSessionExpired: vi.fn(() => false),
}))

beforeEach(() => resetDb())

interface FakeSocket {
  nsp: { name: string }
  data: { userId?: string }
  emitted: Array<{ event: string; payload: unknown }>
  disconnected: boolean
  emit: (event: string, payload: unknown) => void
  disconnect: (close?: boolean) => void
  on: (event: string, listener: () => void) => void
  rooms: Array<string>
  join: (room: string) => Promise<void>
}

function fakeSocket(boardId: string, userId?: string): FakeSocket {
  const socket: FakeSocket = {
    nsp: { name: `/issues/${boardId}` },
    data: { userId },
    emitted: [],
    disconnected: false,
    rooms: [],
    join: (room) => {
      socket.rooms.push(room)
      return Promise.resolve()
    },
    emit: (event, payload) => {
      socket.emitted.push({ event, payload })
    },
    disconnect: () => {
      socket.disconnected = true
    },
    on: () => undefined,
  }
  return socket
}

async function connect(socket: FakeSocket) {
  let onConnection: ((s: FakeSocket) => Promise<void>) | undefined
  let pattern: RegExp | undefined
  const nsp = {
    use: vi.fn(),
    on: (event: string, handler: (s: FakeSocket) => Promise<void>) => {
      if (event === 'connection') onConnection = handler
    },
  }
  setupIssueNamespace({
    of: (name: RegExp) => {
      pattern = name
      return nsp
    },
  } as never)
  await onConnection!(socket)
  return { nsp, pattern: pattern! }
}

async function world() {
  const owner = makeUser()
  const viewer = makeUser()
  const outsider = makeUser()
  const project = makeProject({ ownerId: owner.id })
  await upsertProjectMember({
    projectId: project.id,
    userId: viewer.id,
    role: 'VIEWER',
  })
  const board = await createIssueBoard({ name: 'B', projectId: project.id })
  return { owner, viewer, outsider, board }
}

describe('issue namespace — who may connect', () => {
  it('registers the /issues/:boardId pattern and the shared handshake middleware', async () => {
    const w = await world()
    const { nsp, pattern } = await connect(fakeSocket(w.board.id, w.owner.id))
    expect(pattern.test(`/issues/${w.board.id}`)).toBe(true)
    expect(pattern.test('/canvas/abc')).toBe(false)
    expect(pattern.test('/issues/')).toBe(false)
    expect(pattern.test('/issues/a/b')).toBe(false)
    expect(pattern.test('/issues/not-a-uuid')).toBe(false)
    expect(nsp.use).toHaveBeenCalledTimes(1)
  })

  it('lets a VIEWER connect and tells them the connection is up', async () => {
    const w = await world()
    const socket = fakeSocket(w.board.id, w.viewer.id)
    await connect(socket)
    expect(socket.disconnected).toBe(false)
    expect(socket.rooms).toEqual(['viewers'])
    expect(socket.emitted).toEqual([
      { event: 'connected', payload: { boardId: w.board.id } },
    ])
  })

  it('lets the project owner connect', async () => {
    const w = await world()
    const socket = fakeSocket(w.board.id, w.owner.id)
    await connect(socket)
    expect(socket.disconnected).toBe(false)
  })

  it('disconnects a user with no role on the project', async () => {
    const w = await world()
    const socket = fakeSocket(w.board.id, w.outsider.id)
    await connect(socket)
    expect(socket.disconnected).toBe(true)
    expect(socket.emitted.some((e) => e.event === 'connected')).toBe(false)
    expect(socket.rooms).toEqual([])
  })

  it('disconnects a connection for a board that does not exist', async () => {
    const w = await world()
    const socket = fakeSocket(
      '00000000-0000-4000-8000-000000000000',
      w.owner.id,
    )
    await connect(socket)
    expect(socket.disconnected).toBe(true)
  })

  it('refuses a user who already holds the most sockets one account may', async () => {
    const w = await world()
    for (let i = 0; i < MAX_SOCKETS_PER_USER; i++) {
      admitUserConnection({ on: () => undefined }, w.owner.id)
    }
    const socket = fakeSocket(w.board.id, w.owner.id)
    await connect(socket)
    expect(socket.disconnected).toBe(true)
    expect(socket.rooms).toEqual([])
    _resetUserConnectionsForTests()
  })

  it('disconnects a socket the handshake left without a user', async () => {
    const w = await world()
    const socket = fakeSocket(w.board.id, undefined)
    await connect(socket)
    expect(socket.disconnected).toBe(true)
  })
})

describe('issue push events — broadcast', () => {
  const emitted: Array<{ ns: string; event: string; payload: unknown }> = []

  beforeEach(() => {
    emitted.length = 0
    ;(globalThis as { __lizSocketIO?: unknown }).__lizSocketIO = {
      of: (ns: string) => ({
        to: (room: string) => ({
          emit: (event: string, payload: unknown) =>
            emitted.push({ ns: `${ns}#${room}`, event, payload }),
        }),
      }),
    }
  })

  afterEach(() => {
    delete (globalThis as { __lizSocketIO?: unknown }).__lizSocketIO
  })

  it('issue:changed goes to that board namespace with the ids and nothing else', async () => {
    const w = await world()
    const issue = await createIssue(
      { boardId: w.board.id, title: 't' },
      w.owner.id,
    )
    emitIssueChanged(w.board.id, [issue.id])
    expect(emitted).toEqual([
      {
        ns: `${issueNamespaceName(w.board.id)}#viewers`,
        event: 'issue:changed',
        payload: { boardId: w.board.id, issueIds: [issue.id] },
      },
    ])
  })

  it('board:changed goes to that board namespace only', () => {
    emitBoardChanged('b1')
    expect(emitted).toEqual([
      {
        ns: '/issues/b1#viewers',
        event: 'board:changed',
        payload: { boardId: 'b1' },
      },
    ])
  })

  it('is a silent no-op when there is no live server (dev process)', () => {
    delete (globalThis as { __lizSocketIO?: unknown }).__lizSocketIO
    const spy = vi.spyOn(console, 'error')
    expect(() => emitIssueChanged('b1', ['i1'])).not.toThrow()
    expect(() => emitBoardChanged('b1')).not.toThrow()
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('never throws into the committed write when the server fails', () => {
    ;(globalThis as { __lizSocketIO?: unknown }).__lizSocketIO = {
      of: () => {
        throw new Error('socket down')
      },
    }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => emitBoardChanged('b1')).not.toThrow()
    expect(spy).toHaveBeenCalled()
    spy.mockRestore()
  })
})
