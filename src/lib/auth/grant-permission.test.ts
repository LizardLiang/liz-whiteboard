// @vitest-environment node
// The real grantPermission rules (not a mirror) against the in-memory database.
import { beforeEach, describe, expect, it } from 'vitest'
import {
  grantPermissionAs,
  revokePermissionAs,
  updatePermissionAs,
} from '@/lib/auth/grant-permission'
import { findEffectiveRole, upsertProjectMember } from '@/data/permission'
import { trackSocket } from '@/lib/auth/socket-guard'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'

async function world() {
  const owner = makeUser()
  const adminA = makeUser()
  const adminB = makeUser()
  const project = makeProject({ ownerId: owner.id })
  for (const u of [adminA, adminB]) {
    await upsertProjectMember({
      projectId: project.id,
      userId: u.id,
      role: 'ADMIN',
    })
  }
  return { owner, adminA, adminB, project }
}

const emailOf = async (id: string) => {
  const { db } = await import('@/db')
  return (
    db.prepare('SELECT "email" FROM "User" WHERE "id" = ?').get(id) as {
      email: string
    }
  ).email
}

describe('grantPermission: only an OWNER may change an ADMIN', () => {
  beforeEach(() => resetDb())

  it('refuses an ADMIN demoting another ADMIN, and leaves the role', async () => {
    const w = await world()
    const result = await grantPermissionAs('ADMIN', {
      projectId: w.project.id,
      email: await emailOf(w.adminB.id),
      role: 'VIEWER',
    })
    expect(result).toMatchObject({ error: 'FORBIDDEN', status: 403 })
    expect(await findEffectiveRole(w.adminB.id, w.project.id)).toBe('ADMIN')
  })

  it('lets the OWNER change an ADMIN', async () => {
    const w = await world()
    const result = await grantPermissionAs('OWNER', {
      projectId: w.project.id,
      email: await emailOf(w.adminB.id),
      role: 'VIEWER',
    })
    expect(result).toMatchObject({ success: true })
    expect(await findEffectiveRole(w.adminB.id, w.project.id)).toBe('VIEWER')
  })

  it('refuses a grant that names the project owner, and writes and cuts nothing', async () => {
    const w = await world()
    const ownerSocket = fakeSocket(w.owner.id, w.project.id)
    trackSocket(ownerSocket)
    const ownerEmail = await emailOf(w.owner.id)

    for (const actor of ['ADMIN', 'OWNER'] as const) {
      for (const role of ['VIEWER', 'EDITOR', 'ADMIN'] as const) {
        expect(
          await grantPermissionAs(actor, {
            projectId: w.project.id,
            email: ownerEmail,
            role,
          }),
        ).toMatchObject({
          error: 'FORBIDDEN',
          status: 403,
          message: "Cannot modify the project owner's access",
        })
      }
    }

    expect(await findEffectiveRole(w.owner.id, w.project.id)).toBe('OWNER')
    const { db } = await import('@/db')
    expect(
      db
        .prepare('SELECT COUNT(*) AS n FROM "ProjectMember" WHERE "userId" = ?')
        .get(w.owner.id),
    ).toMatchObject({ n: 0 })
    expect(ownerSocket.disconnected).toBe(false)
  })

  it('still lets an ADMIN grant a role to a non-admin', async () => {
    const w = await world()
    const viewer = makeUser()
    const result = await grantPermissionAs('ADMIN', {
      projectId: w.project.id,
      email: await emailOf(viewer.id),
      role: 'EDITOR',
    })
    expect(result).toMatchObject({ success: true })
  })
})

function fakeSocket(userId: string, projectId: string) {
  const socket = {
    connected: true,
    data: {
      userId,
      projectId,
      sessionId: '',
      sessionExpiresAt: Date.now() + 1e6,
    },
    disconnected: false,
    disconnect() {
      socket.disconnected = true
    },
    emit() {},
    on() {},
  }
  return socket
}

describe('updatePermission: the project owner is off limits (P-2)', () => {
  beforeEach(() => resetDb())

  it('refuses an ADMIN writing a member row for the owner, and cuts nothing', async () => {
    const w = await world()
    const ownerSocket = fakeSocket(w.owner.id, w.project.id)
    trackSocket(ownerSocket)

    const result = await updatePermissionAs('ADMIN', {
      projectId: w.project.id,
      userId: w.owner.id,
      role: 'VIEWER',
    })

    expect(result).toMatchObject({ error: 'FORBIDDEN', status: 403 })
    expect(await findEffectiveRole(w.owner.id, w.project.id)).toBe('OWNER')
    const { db } = await import('@/db')
    expect(
      db
        .prepare('SELECT COUNT(*) AS n FROM "ProjectMember" WHERE "userId" = ?')
        .get(w.owner.id),
    ).toMatchObject({ n: 0 })
    expect(ownerSocket.disconnected).toBe(false)
  })

  it('refuses an ADMIN changing another ADMIN, lets the OWNER, and cuts the target sockets', async () => {
    const w = await world()
    expect(
      await updatePermissionAs('ADMIN', {
        projectId: w.project.id,
        userId: w.adminB.id,
        role: 'VIEWER',
      }),
    ).toMatchObject({ error: 'FORBIDDEN', status: 403 })

    const socket = fakeSocket(w.adminB.id, w.project.id)
    trackSocket(socket)
    expect(
      await updatePermissionAs('OWNER', {
        projectId: w.project.id,
        userId: w.adminB.id,
        role: 'VIEWER',
      }),
    ).toMatchObject({ success: true })
    expect(await findEffectiveRole(w.adminB.id, w.project.id)).toBe('VIEWER')
    expect(socket.disconnected).toBe(true)
  })
})

describe('revokePermission', () => {
  beforeEach(() => resetDb())

  it('refuses the owner and an ADMIN revoking an ADMIN, with the remove wording', async () => {
    const w = await world()
    expect(
      await revokePermissionAs('ADMIN', {
        projectId: w.project.id,
        userId: w.owner.id,
      }),
    ).toMatchObject({
      error: 'FORBIDDEN',
      status: 403,
      message: "Cannot remove the project owner's access",
    })
    expect(
      await revokePermissionAs('ADMIN', {
        projectId: w.project.id,
        userId: w.adminB.id,
      }),
    ).toMatchObject({
      error: 'FORBIDDEN',
      status: 403,
      message: 'Only the project owner can remove an admin',
    })
    expect(await findEffectiveRole(w.adminB.id, w.project.id)).toBe('ADMIN')
  })

  it('removes the role and cuts the removed user sockets', async () => {
    const w = await world()
    const socket = fakeSocket(w.adminB.id, w.project.id)
    trackSocket(socket)
    expect(
      await revokePermissionAs('OWNER', {
        projectId: w.project.id,
        userId: w.adminB.id,
      }),
    ).toMatchObject({ success: true })
    expect(socket.disconnected).toBe(true)
  })
})
