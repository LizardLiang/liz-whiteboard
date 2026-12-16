// src/routes/api/permissions.ts
// Project permission management server functions

import { createServerFn } from '@tanstack/react-start'
import { requireAuth } from '@/lib/auth/middleware'
import {
  grantPermissionAs,
  revokePermissionAs,
  updatePermissionAs,
} from '@/lib/auth/grant-permission'
import { hasMinimumRole } from '@/lib/auth/permissions'
import { findEffectiveRole, findProjectMembers } from '@/data/permission'
import { findUserById } from '@/data/user'
import { findProjectById } from '@/data/project'
import {
  grantPermissionSchema,
  revokePermissionSchema,
  updatePermissionSchema,
} from '@/data/schema'

/**
 * List all permissions for a project.
 * Requires ADMIN or OWNER effective role.
 *
 * @requires admin
 */
export const listProjectPermissions = createServerFn({ method: 'GET' })
  .inputValidator((projectId: unknown) => {
    if (typeof projectId !== 'string') throw new Error('Invalid projectId')
    return projectId
  })
  .handler(
    requireAuth(async ({ user }, projectId) => {
      const role = await findEffectiveRole(user.id, projectId)
      if (!hasMinimumRole(role, 'ADMIN')) {
        return {
          error: 'FORBIDDEN' as const,
          status: 403,
          message: 'Only ADMIN or OWNER can view permissions',
        }
      }

      // Get project owner info
      const project = await findProjectById(projectId)
      const ownerUser = project?.ownerId
        ? await findUserById(project.ownerId)
        : null
      const owner = ownerUser
        ? {
            id: ownerUser.id,
            username: ownerUser.username,
            email: ownerUser.email,
          }
        : null

      const members = await findProjectMembers(projectId)

      return {
        owner,
        members: members.map((m) => ({
          userId: m.userId,
          username: m.user.username,
          email: m.user.email,
          role: m.role,
        })),
      }
    }),
  )

/**
 * Grant a permission to a user by email.
 * Requires ADMIN or OWNER effective role.
 *
 * @requires admin
 */
export const grantPermission = createServerFn({ method: 'POST' })
  .inputValidator((data: unknown) => grantPermissionSchema.parse(data))
  .handler(
    requireAuth(async ({ user }, data) => {
      const effectiveRole = await findEffectiveRole(user.id, data.projectId)
      if (!hasMinimumRole(effectiveRole, 'ADMIN')) {
        return {
          error: 'FORBIDDEN' as const,
          status: 403,
          message: 'Only ADMIN or OWNER can grant permissions',
        }
      }
      return grantPermissionAs(effectiveRole, data)
    }),
  )

/**
 * Update a user's role on a project.
 * Requires ADMIN or OWNER. Only OWNER can change an ADMIN's role.
 *
 * @requires admin
 */
export const updatePermission = createServerFn({ method: 'POST' })
  .inputValidator((data: unknown) => updatePermissionSchema.parse(data))
  .handler(
    requireAuth(async ({ user }, data) => {
      const effectiveRole = await findEffectiveRole(user.id, data.projectId)
      if (!hasMinimumRole(effectiveRole, 'ADMIN')) {
        return {
          error: 'FORBIDDEN' as const,
          status: 403,
          message: 'Only ADMIN or OWNER can update permissions',
        }
      }

      return updatePermissionAs(effectiveRole, data)
    }),
  )

/**
 * Revoke a user's permission on a project.
 * Requires ADMIN or OWNER. Rules:
 * - Owner cannot be removed (ownership is on Project.ownerId)
 * - Only OWNER can remove an ADMIN
 *
 * @requires admin
 */
export const revokePermission = createServerFn({ method: 'POST' })
  .inputValidator((data: unknown) => revokePermissionSchema.parse(data))
  .handler(
    requireAuth(async ({ user }, data) => {
      const effectiveRole = await findEffectiveRole(user.id, data.projectId)
      if (!hasMinimumRole(effectiveRole, 'ADMIN')) {
        return {
          error: 'FORBIDDEN' as const,
          status: 403,
          message: 'Only ADMIN or OWNER can revoke permissions',
        }
      }

      return revokePermissionAs(effectiveRole, data)
    }),
  )
