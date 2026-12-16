// src/lib/auth/grant-permission.ts
// The rules of granting, updating and revoking a project role, apart from the caller's
// own ADMIN check (that stays in the server function). Grant, update and revoke each
// apply the owner guard and the "only an OWNER may change an ADMIN" rule; one test file
// covers all three, so a copy that drifts fails there. Server-only: it lives outside the route file so
// the client bundle never pulls the data layer in through an exported helper.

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

/**
 * Change a user's role on a project, after the caller is known to be ADMIN or
 * OWNER. The project owner's access lives on Project.ownerId and is never
 * edited here; only an OWNER may change an ADMIN.
 */
export async function updatePermissionAs(
  effectiveRole: Awaited<ReturnType<typeof findEffectiveRole>>,
  data: z.infer<typeof updatePermissionSchema>,
) {
  const project = await findProjectById(data.projectId)
  if (project?.ownerId === data.userId) {
    return {
      error: 'FORBIDDEN' as const,
      status: 403,
      message: "Cannot modify the project owner's access",
    }
  }

  const targetRole = await findEffectiveRole(data.userId, data.projectId)
  if (targetRole === 'ADMIN' && effectiveRole !== 'OWNER') {
    return {
      error: 'FORBIDDEN' as const,
      status: 403,
      message: "Only the project owner can change an admin's role",
    }
  }

  const member = await upsertProjectMember({
    projectId: data.projectId,
    userId: data.userId,
    role: data.role,
  })
  disconnectUserFromProject(data.userId, data.projectId)

  return { success: true, member }
}

/**
 * Remove a user's role on a project, after the caller is known to be ADMIN or
 * OWNER. The owner cannot be removed; only an OWNER may remove an ADMIN.
 */
export async function revokePermissionAs(
  effectiveRole: Awaited<ReturnType<typeof findEffectiveRole>>,
  data: z.infer<typeof revokePermissionSchema>,
) {
  const project = await findProjectById(data.projectId)
  if (project?.ownerId === data.userId) {
    return {
      error: 'FORBIDDEN' as const,
      status: 403,
      message: "Cannot remove the project owner's access",
    }
  }

  const targetRole = await findEffectiveRole(data.userId, data.projectId)
  if (targetRole === 'ADMIN' && effectiveRole !== 'OWNER') {
    return {
      error: 'FORBIDDEN' as const,
      status: 403,
      message: 'Only the project owner can remove an admin',
    }
  }

  await deleteProjectMember(data.projectId, data.userId)
  disconnectUserFromProject(data.userId, data.projectId)
  return { success: true }
}
