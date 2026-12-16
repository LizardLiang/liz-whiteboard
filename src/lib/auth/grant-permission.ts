// src/lib/auth/grant-permission.ts
// The rules of granting a project role by email, apart from the caller's own ADMIN check
// (that stays in the server function). Server-only: it lives outside the route file so
// the client bundle never pulls the data layer in through an exported helper.

import type { z } from 'zod'
import type { grantPermissionSchema } from '@/data/schema'
import { findEffectiveRole, upsertProjectMember } from '@/data/permission'
import { disconnectUserFromProject } from '@/lib/auth/socket-guard'
import { findUserByEmail } from '@/data/user'
import { findProjectById } from '@/data/project'

/**
 * The grant rules after the caller is known to be ADMIN or OWNER, as a plain
 * function so a test can run the real code. Only an OWNER may change an ADMIN,
 * the same rule update and revoke apply.
 */
export async function grantPermissionAs(
  effectiveRole: Awaited<ReturnType<typeof findEffectiveRole>>,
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

  // Prevent modifying the owner
  const project = await findProjectById(data.projectId)
  if (project?.ownerId === targetUser.id) {
    return {
      error: 'FORBIDDEN' as const,
      status: 403,
      message: "Cannot modify the project owner's access",
    }
  }

  // Only OWNER can change an ADMIN: the upsert below would otherwise let one
  // admin demote another.
  const targetRole = await findEffectiveRole(targetUser.id, data.projectId)
  if (targetRole === 'ADMIN' && effectiveRole !== 'OWNER') {
    return {
      error: 'FORBIDDEN' as const,
      status: 403,
      message: "Only the project owner can change an admin's role",
    }
  }

  // Upsert the permission (create or update)
  const member = await upsertProjectMember({
    projectId: data.projectId,
    userId: targetUser.id,
    role: data.role,
  })
  disconnectUserFromProject(targetUser.id, data.projectId)

  return { success: true, member }
}
