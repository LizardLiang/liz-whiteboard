// @vitest-environment node
// src/routes/api/socket-hardening.test.ts
// Real Socket.IO server (initializeSocketIO) + real clients + real database:
//   S3  namespace names are UUID-only and empty child namespaces are removed
//   S4  a removed member / a logged-out or expired session loses its sockets
//   S10 a handshake from a foreign Origin is refused

import { createServer } from 'node:http'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest'
import { io as connect } from 'socket.io-client'
import { initializeSocketIO } from './collaboration'
import type { AddressInfo } from 'node:net'
import type { Socket } from 'socket.io-client'
import type { Server as SocketIOServer } from 'socket.io'
import { deleteCanvasBoard } from '@/data/canvas-board'
import { createFolder, deleteFolder } from '@/data/folder'
import { createIssueBoard, deleteIssueBoard } from '@/data/issue-board'
import { deleteWhiteboard } from '@/data/whiteboard'
import { createProjectMember, deleteProjectMember } from '@/data/permission'
import { db } from '@/db'
import { createUserSession } from '@/lib/auth/session'
import {
  disconnectSession,
  disconnectUserFromProject,
  recheckTrackedSockets,
} from '@/lib/auth/socket-guard'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'

let server: ReturnType<typeof createServer>
let ioServer: SocketIOServer
let baseUrl = ''
const clients: Array<Socket> = []

beforeAll(async () => {
  server = createServer()
  ioServer = initializeSocketIO(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  await waitFor(() => (globalThis.__lizGuardedSockets?.size ?? 0) === 0)
})

afterAll(async () => {
  await ioServer.close()
})

beforeEach(() => {
  resetDb()
})

function open(
  path: string,
  opts: { cookie?: string; origin?: string; fetchSite?: string } = {},
): Socket {
  const headers: Record<string, string> = {}
  if (opts.cookie) headers.cookie = opts.cookie
  if (opts.origin) headers.origin = opts.origin
  // Node sends neither header; a browser's same-origin request with no Origin
  // says so in Sec-Fetch-Site.
  else if (opts.cookie) {
    const site = opts.fetchSite ?? 'same-origin'
    if (site) headers['sec-fetch-site'] = site
  }
  const socket = connect(`${baseUrl}${path}`, {
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    extraHeaders: headers,
  })
  clients.push(socket)
  return socket
}

function once(socket: Socket, event: string): Promise<unknown> {
  return new Promise((resolve) => socket.once(event, resolve))
}

async function member(role: 'VIEWER' | 'EDITOR' = 'VIEWER') {
  const owner = makeUser()
  const project = makeProject({ ownerId: owner.id })
  const board = await createIssueBoard({ name: 'Board', projectId: project.id })
  const user = makeUser()
  await createProjectMember({
    projectId: project.id,
    userId: user.id,
    role,
  })
  const { token, session } = await createUserSession(user.id, false)
  return {
    owner,
    project,
    board,
    user,
    session,
    cookie: `session_token=${token}`,
  }
}

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}

const nspNames = (): Array<string> => [
  ...(ioServer as unknown as { _nsps: Map<string, unknown> })._nsps.keys(),
]

describe('S3: namespace names', () => {
  it.each(['issues', 'canvas', 'whiteboard'])(
    'refuses a non-uuid /%s name and creates no namespace for it',
    async (prefix) => {
      const m = await member()
      const before = nspNames().length
      const socket = open(`/${prefix}/not-a-uuid`, { cookie: m.cookie })
      const error = (await once(socket, 'connect_error')) as Error
      expect(error.message).toMatch(/invalid namespace/i)
      expect(nspNames().length).toBe(before)
      expect(nspNames()).not.toContain(`/${prefix}/not-a-uuid`)
    },
  )

  it('removes the child namespace once its last socket has gone', async () => {
    const m = await member()
    const name = `/issues/${m.board.id}`
    const socket = open(name, { cookie: m.cookie })
    await once(socket, 'connected')
    expect(nspNames()).toContain(name)
    socket.close()
    await waitFor(() => !nspNames().includes(name))
  })

  it('removes the namespace created by an unauthenticated attempt', async () => {
    const name = `/issues/${crypto.randomUUID()}`
    const socket = open(name)
    await once(socket, 'connect_error')
    await waitFor(() => !nspNames().includes(name))
  })
})

describe('S10: Origin check', () => {
  it('refuses a handshake from a foreign Origin', async () => {
    const m = await member()
    const socket = open(`/issues/${m.board.id}`, {
      cookie: m.cookie,
      origin: 'https://evil.example',
    })
    await once(socket, 'connect_error')
    expect(socket.connected).toBe(false)
  })

  it('accepts a dev (localhost) Origin outside production', async () => {
    const m = await member()
    const socket = open(`/issues/${m.board.id}`, {
      cookie: m.cookie,
      origin: 'http://localhost:3000',
    })
    await once(socket, 'connected')
  })

  it('accepts a same-origin cookie handshake that carries no Origin', async () => {
    const m = await member()
    const socket = open(`/issues/${m.board.id}`, { cookie: m.cookie })
    await once(socket, 'connected')
  })

  it('refuses a cookie handshake with neither Origin nor Sec-Fetch-Site', async () => {
    const m = await member()
    const socket = open(`/issues/${m.board.id}`, {
      cookie: m.cookie,
      fetchSite: '',
    })
    await once(socket, 'connect_error')
    expect(socket.connected).toBe(false)
  })
})

describe('S4: access revoked while connected', () => {
  it('disconnects a removed member (periodic re-check)', async () => {
    const m = await member()
    const socket = open(`/issues/${m.board.id}`, { cookie: m.cookie })
    await once(socket, 'connected')

    // Removed behind the server's back: only the re-check can notice.
    db.prepare('DELETE FROM "ProjectMember" WHERE "userId" = ?').run(m.user.id)
    const gone = once(socket, 'disconnect')
    expect(await recheckTrackedSockets()).toBe(1)
    await gone
    expect(socket.connected).toBe(false)
  })

  it('disconnects a removed member at once (member removal hook)', async () => {
    const m = await member()
    const socket = open(`/issues/${m.board.id}`, { cookie: m.cookie })
    await once(socket, 'connected')

    const gone = once(socket, 'disconnect')
    await deleteProjectMember(m.project.id, m.user.id)
    await gone
  })

  it('leaves another user in the same project connected', async () => {
    const m = await member()
    const other = makeUser()
    await createProjectMember({
      projectId: m.project.id,
      userId: other.id,
      role: 'VIEWER',
    })
    const otherSession = await createUserSession(other.id, false)
    const mine = open(`/issues/${m.board.id}`, { cookie: m.cookie })
    const theirs = open(`/issues/${m.board.id}`, {
      cookie: `session_token=${otherSession.token}`,
    })
    await Promise.all([once(mine, 'connected'), once(theirs, 'connected')])

    const gone = once(mine, 'disconnect')
    disconnectUserFromProject(m.user.id, m.project.id)
    await gone
    expect(theirs.connected).toBe(true)
  })

  it('disconnects on logout (session revoke)', async () => {
    const m = await member()
    const socket = open(`/issues/${m.board.id}`, { cookie: m.cookie })
    await once(socket, 'connected')

    db.prepare('DELETE FROM "Session" WHERE "id" = ?').run(m.session.id)
    const gone = once(socket, 'disconnect')
    expect(disconnectSession(m.session.id)).toBe(1)
    await gone
  })

  it('disconnects a socket whose session row vanished or expired (periodic re-check)', async () => {
    const m = await member()
    const socket = open(`/issues/${m.board.id}`, { cookie: m.cookie })
    await once(socket, 'connected')
    expect(await recheckTrackedSockets()).toBe(0)

    db.prepare('UPDATE "Session" SET "expiresAt" = ? WHERE "id" = ?').run(
      Date.now() - 1000,
      m.session.id,
    )
    const gone = once(socket, 'disconnect')
    expect(await recheckTrackedSockets()).toBe(1)
    await gone
  })

  it('applies to the /canvas and /whiteboard namespaces', async () => {
    const m = await member('EDITOR')
    const { makeCanvasBoard, makeWhiteboard } = await import(
      '@/test/db-helpers'
    )
    const canvas = makeCanvasBoard({ projectId: m.project.id })
    const whiteboard = makeWhiteboard({ projectId: m.project.id })
    const c = open(`/canvas/${canvas.id}`, { cookie: m.cookie })
    const w = open(`/whiteboard/${whiteboard.id}`, { cookie: m.cookie })
    await Promise.all([once(c, 'connected'), once(w, 'connected')])

    const gone = Promise.all([once(c, 'disconnect'), once(w, 'disconnect')])
    await deleteProjectMember(m.project.id, m.user.id)
    await gone
  })
})

describe('S5: a deleted board closes its sockets (periodic re-check)', () => {
  async function threeBoards() {
    const m = await member('EDITOR')
    const { makeCanvasBoard, makeWhiteboard } = await import(
      '@/test/db-helpers'
    )
    const folder = await createFolder({ name: 'F', projectId: m.project.id })
    const canvas = makeCanvasBoard({ projectId: m.project.id })
    const whiteboard = makeWhiteboard({ projectId: m.project.id })
    const sockets = {
      whiteboard: open(`/whiteboard/${whiteboard.id}`, { cookie: m.cookie }),
      canvas: open(`/canvas/${canvas.id}`, { cookie: m.cookie }),
      issues: open(`/issues/${m.board.id}`, { cookie: m.cookie }),
    }
    await Promise.all(
      Object.values(sockets).map((s) => once(s, 'connected')),
    )
    expect(await recheckTrackedSockets()).toBe(0)
    return { m, folder, canvas, whiteboard, sockets }
  }

  it.each(['whiteboard', 'canvas', 'issues'] as const)(
    'closes only the socket of the deleted %s board',
    async (kind) => {
      const { m, canvas, whiteboard, sockets } = await threeBoards()
      const gone = once(sockets[kind], 'disconnect')

      if (kind === 'whiteboard') await deleteWhiteboard(whiteboard.id)
      else if (kind === 'canvas') await deleteCanvasBoard(canvas.id)
      else await deleteIssueBoard(m.board.id)

      expect(await recheckTrackedSockets()).toBe(1)
      await gone
      const open_ = Object.values(sockets).filter((s) => s.connected)
      expect(open_).toHaveLength(2)
    },
  )

  it('closes the sockets of boards that went with their folder', async () => {
    const { m, folder, canvas, whiteboard, sockets } = await threeBoards()
    for (const [table, id] of [
      ['Whiteboard', whiteboard.id],
      ['CanvasBoard', canvas.id],
      ['IssueBoard', m.board.id],
    ]) {
      db.prepare(`UPDATE "${table}" SET "folderId" = ? WHERE "id" = ?`).run(
        folder.id,
        id,
      )
    }
    const gone = Promise.all(
      Object.values(sockets).map((s) => once(s, 'disconnect')),
    )

    await deleteFolder(folder.id)

    expect(await recheckTrackedSockets()).toBe(3)
    await gone
  })
})
