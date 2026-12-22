// src/lib/oauth/connections-handlers.ts
// Connected-apps server-fn HANDLER LOGIC for /settings/connections —
// deliberately kept out of src/routes/api/oauth-connections.ts. Same split
// rationale as src/lib/oauth/consent-handlers.ts / src/lib/invite/handlers.ts.

import type { AuthContext } from '@/lib/auth/middleware'
import type { RevokeGrant } from '@/data/schema'

export interface ConnectedApp {
  clientId: string
  clientName: string
  scopes: Array<string>
  grantedAt: number
}

/**
 * List the current user's approved (unverified) OAuth clients — DCR-registered
 * ones and CIMD clients from origins outside CIMD_TRUSTED_ORIGINS.
 *
 * NO NETWORK (mcp-oauth-open-cimd, 2026-08-19): this used to call
 * resolveClient() per grant to get a display name. Two reasons that had to go.
 * First, a grant key of a CIMD client (grants.ts grantKeyFor) is itself an
 * absolute https URL — so resolveClient() would try to
 * fetch a CIMD document from it, fail, and fall back to the raw string
 * anyway. Second, with open resolution those origins are caller-supplied, so
 * rendering this page would fire one outbound request per grant at whatever
 * hosts an attacker had talked the user into approving. The name is captured
 * at consent time instead (OauthGrant.clientName).
 */
export async function listConnectedAppsHandler(
  { user }: AuthContext,
  _data: undefined,
): Promise<{ apps: Array<ConnectedApp> }> {
  const { appKeyOfGrant, listGrants } = await import('./grants')
  const { listRefreshClients } = await import('./tokens')
  const { getOAuthConfig, findClient } = await import('./config')

  const grants = listGrants(user.id)
  const apps = grants.map((grant) => ({
    clientId: grant.clientId,
    // Pre-mcp-oauth-open-cimd rows have no captured name; the grant key is
    // the honest fallback and revoke still works from it.
    clientName: grant.clientName ?? grant.clientId,
    scopes: grant.scope.split(' ').filter(Boolean),
    grantedAt: grant.grantedAt,
  }))

  // First-party and trusted clients approve without a consent screen, so they have
  // no grant, yet each one holds a login (refresh token) of this user. List those
  // too, so the user can end any login that is not theirs; revoking one deletes its
  // tokens the same way (revokeGrant).
  const config = getOAuthConfig()
  const listed = new Set(apps.map((app) => appKeyOfGrant(app.clientId)))
  for (const login of listRefreshClients(user.id)) {
    // login.clientId is the app key the rows are stored and revoked under.
    const key = login.clientId
    if (listed.has(key)) continue
    listed.add(key)
    apps.push({
      clientId: key,
      clientName: findClient(key, config)?.name ?? key,
      scopes: login.scope.split(' ').filter(Boolean),
      grantedAt: login.since,
    })
  }

  return { apps }
}

/**
 * Revoke a connected app: deletes the grant AND the matching
 * OauthRefreshToken rows (src/lib/oauth/grants.ts's revokeGrant), so access
 * stops at the next refresh. Idempotent.
 */
export async function revokeConnectedAppHandler(
  { user }: AuthContext,
  data: RevokeGrant,
): Promise<{ success: true }> {
  const { revokeGrant } = await import('./grants')
  revokeGrant(user.id, data.clientId)
  console.log(
    `[oauth/connections] Revoked client=${data.clientId} user=${user.id}`,
  )
  return { success: true }
}
