// src/lib/auth/grant-permission.ts
// The rules of granting, updating and revoking a project role, apart from the
// caller's own ADMIN check (that stays in the server function). All three go
// through guardTarget, so the owner guard and the "only an OWNER may change an
// ADMIN" rule exist once. Server-only: it lives outside the route file so the
// client bundle never pulls the data layer in through an exported helper.
import type { z } from 'zod'
import type {
  grantPermissionSchema,
  revokePermissionSchema,
  updatePermissionSchema,
} from '@/data/schema'
import {
  deleteProjectMember,
  findEffectiveRole,
  upsertProjectMember,
} from '@/data/permission'
import { disconnectUserFromProject } from '@/lib/auth/socket-guard'
import { findUserByEmail } from '@/data/user'
import { findProjectById } from '@/data/project'

type EffectiveRole = Awaited<ReturnType<typeof findEffectiveRole>>

const CHANGE_MESSAGES = {
  owner: "Cannot modify the project owner's access",
  admin: "Only the project owner can change an admin's role",
}

const REMOVE_MESSAGES = {
  owner: "Cannot remove the project owner's access",
  admin: 'Only the project owner can remove an admin',
}

/**
 * The guard every role change runs before it writes. Returns the 403 to send,
 * or null when the actor may act on the target. The project owner's access
 * lives on Project.ownerId and is never edited here; only an OWNER may change
 * or remove an ADMIN.
 */
async function guardTarget(
  actorRole: EffectiveRole,
  projectId: string,
  targetUserId: string,
  messages: { owner: string; admin: string },
) {
  const project = await findProjectById(projectId)
  if (project?.ownerId === targetUserId) {
    return { error: 'FORBIDDEN' as const, status: 403, message: messages.owner }
  }

  const targetRole = await findEffectiveRole(targetUserId, projectId)
  if (targetRole === 'ADMIN' && actorRole !== 'OWNER') {
    return {
      error: 'FORBIDDEN' as const,
      status: 403,
      message: messages.admin,
    }
  }

  return null
}

/**
 * The grant rules after the caller is known to be ADMIN or OWNER, as a plain
 * function so a test can run the real code.
 */
export async function grantPermissionAs(
  actorRole: EffectiveRole,
  data: z.infer<typeof grantPermissionSchema>,
) {
  // Find target user by email
  const targetUser = await findUserByEmail(data.email)
  if (!targetUser) {
    return {
      error: 'USER_NOT_FOUND' as const,
      status: 404,
      message: 'No user found with that email address',
    }
  }

  const refused = await guardTarget(
    actorRole,
    data.projectId,
    targetUser.id,
    CHANGE_MESSAGES,
  )
  if (refused) return refused

  // Upsert the permission (create or update)
  const member = await upsertProjectMember({
    projectId: data.projectId,
    userId: targetUser.id,
    role: data.role,
  })
  disconnectUserFromProject(targetUser.id, data.projectId)

  return { success: true, member }
}

/** Change a user's role on a project, after the caller is known to be ADMIN or OWNER. */
export async function updatePermissionAs(
  actorRole: EffectiveRole,
  data: z.infer<typeof updatePermissionSchema>,
) {
  const refused = await guardTarget(
    actorRole,
    data.projectId,
    data.userId,
    CHANGE_MESSAGES,
  )
  if (refused) return refused

  const member = await upsertProjectMember({
    projectId: data.projectId,
    userId: data.userId,
    role: data.role,
  })
  disconnectUserFromProject(data.userId, data.projectId)

  return { success: true, member }
}

/** Remove a user's role on a project, after the caller is known to be ADMIN or OWNER. */
export async function revokePermissionAs(
  actorRole: EffectiveRole,
  data: z.infer<typeof revokePermissionSchema>,
) {
  const refused = await guardTarget(
    actorRole,
    data.projectId,
    data.userId,
    REMOVE_MESSAGES,
  )
  if (refused) return refused

  await deleteProjectMember(data.projectId, data.userId)
  disconnectUserFromProject(data.userId, data.projectId)
  return { success: true }
}
