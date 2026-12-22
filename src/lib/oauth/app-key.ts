// src/lib/oauth/app-key.ts
import { isCimdUrl } from './cimd-origins'

/**
 * The app a client id belongs to: the ORIGIN for a CIMD document URL, the value
 * verbatim otherwise. Refresh-token rows, authorization codes, the login cap,
 * the per-app limit and revocation use it, so a client_id with a new path per
 * login is still one app. Consent rows are keyed by the exact client instead
 * (grantKeyFor).
 */
export function appKeyFor(clientId: string): string {
  if (!isCimdUrl(clientId)) return clientId
  return new URL(clientId).origin
}
