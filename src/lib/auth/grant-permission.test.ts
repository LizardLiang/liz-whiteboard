// @vitest-environment node
// The real grantPermission rules (not a mirror) against the in-memory database.
import { beforeEach, describe, expect, it } from 'vitest'
import { grantPermissionAs } from '@/lib/auth/grant-permission'
import { findEffectiveRole, upsertProjectMember } from '@/data/permission'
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
