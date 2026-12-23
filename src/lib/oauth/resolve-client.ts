// src/lib/oauth/resolve-client.ts
// Client resolution seam used by /authorize and /token.
//
// Resolution order (see decision tree in the tactical plan):
//   1. clientId is an absolute https URL  -> CIMD (src/lib/oauth/cimd.ts)
//   2. clientId matches the static allowlist (OAUTH_ALLOWED_CLIENTS /
//      DEFAULT_MCP_CLIENT)                 -> findClient() (unchanged)
//   3. clientId matches an OauthClient DB row (DCR)
//                                           -> getClient() (src/lib/oauth/clients.ts)
//   4. none of the above                   -> null (unauthorized_client / invalid_client)
//
// CIMD resolution returns `trusted: true` ONLY for origins in
// CIMD_TRUSTED_ORIGINS (src/lib/oauth/cimd-origins.ts); since
// mcp-oauth-open-cimd (2026-08-19) any other https origin still resolves, but
// with `trusted: false`. DCR rows are always persisted `trusted: false` (see
// src/lib/oauth/clients.ts). /authorize never auto-approves a client where
// `firstParty || trusted` is false; it routes it through the consent screen
// instead (src/routes/oauth/consent.tsx, mcp-oauth-dcr-consent, 2026-08-06).

import { findClient, getOAuthConfig } from './config'
import {
  isCimdUrl,
  isOpenCimdEnabled,
  isTrustedCimdOrigin,
} from './cimd-origins'
import type { OAuthClient } from './config'

// Resolves as CIMD when the client_id is an https URL — or a named
// CIMD_TEST_ORIGINS entry, which the e2e suite serves over plain http and
// which is ignored in production (src/lib/oauth/cimd-origins.ts).

/**
 * Whether resolving this client_id would send an outbound request: a CIMD URL
 * that may be fetched and is not cached. Never touches the network.
 *
 * /authorize validates the session first in that case, so an anonymous caller
 * cannot make the server fetch a URL, whatever its origin.
 */
export async function needsDocumentFetch(clientId: string): Promise<boolean> {
  if (!clientId || !isCimdUrl(clientId)) return false
  if (!isOpenCimdEnabled() && !isTrustedCimdOrigin(new URL(clientId).origin)) {
    return false
  }
  const { hasCachedOutcome } = await import('./cimd')
  return !hasCachedOutcome(clientId)
}

export interface ResolveClientOptions {
  /**
   * W4 fix: pass true ONLY from the refresh_token grant handler
   * (src/routes/token.ts). Lets CIMD resolution fall back to a
   * last-known-good cached client on a transient claude.ai outage, so a
   * valid, previously-issued refresh token isn't rejected just because the
   * CIMD document couldn't be re-fetched right now. /authorize and the
   * authorization_code grant must NEVER set this — they always require a
   * fresh (or still-live short-TTL-cached) CIMD resolution.
   */
  forRefresh?: boolean
}

export async function resolveClient(
  clientId: string,
  opts: ResolveClientOptions = {},
): Promise<OAuthClient | null> {
  if (!clientId) return null

  if (isCimdUrl(clientId)) {
    const { resolveCimdClient } = await import('./cimd')
    return resolveCimdClient(clientId, {
      allowStaleOnFailure: opts.forRefresh === true,
    })
  }

  const config = getOAuthConfig()
  const staticClient = findClient(clientId, config)
  if (staticClient) return staticClient

  const { getClient } = await import('./clients')
  return getClient(clientId)
}
