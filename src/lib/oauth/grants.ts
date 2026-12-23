// src/lib/oauth/grants.ts
// Persisted per-user consent grant store (mcp-oauth-dcr-consent) — the
// "remember until explicitly revoked" half of the untrusted-client consent
// flow. Persisted in SQLite (OauthGrant table, additive
// CREATE TABLE IF NOT EXISTS in src/data/schema-sql.ts, next to OauthClient).
//
// A row here means the user approved a given (untrusted, DCR-registered)
// client for `scope` on the consent screen (src/routes/oauth/consent.tsx).
// /authorize (src/routes/authorize.ts) consults getGrant()/scopeCovers()
// before showing consent again: same-or-narrower scope skips the prompt,
// scope escalation re-prompts (a fresh upsertGrant() call replaces the row).
//
// revokeGrant() MUST also delete the matching OauthRefreshToken rows (that
// table already carries both userId and clientId — src/lib/oauth/tokens.ts)
// so a revoked client gets no new token. It also raises the user's version of
// the app (token-version.ts), which ends the access, collaboration and render
// tokens already signed for it, and closes its live sockets.
//
// Trusted/first-party clients never get a row here — they hit the
// unconditional auto-approve branch in authorize.ts and never reach the
// consent/grant path. UNTRUSTED CIMD clients DO get rows since
// mcp-oauth-open-cimd (2026-08-19).
//
// TWO KEYS. A consent row is keyed by the exact client (grantKeyFor: the full
// CIMD document URL plus its redirect_uris), so a different document or a
// changed redirect address asks again. Refresh-token rows are keyed by the app
// (appKeyFor: the CIMD origin), which is also the unit of revocation.

import { createHash } from 'node:crypto'
import { isCimdUrl } from './cimd-origins'
import { appKeyFor } from './app-key'
import { revokeCodesFor } from './codes'
import { endAppTokens } from './token-version'
import { disconnectApp } from '@/lib/auth/socket-registry'
import { db, nowMs, transaction } from '@/db'

export interface OauthGrant {
  userId: string
  /** Grant key (grantKeyFor): a CIMD client_id with a redirect_uris hash, or a static/DCR client id verbatim. */
  clientId: string
  /** Space-delimited scope string, same shape as AuthCode.scope. */
  scope: string
  grantedAt: number
  /**
   * Display name captured at consent time. Lets /settings/connections render
   * without resolving anything over the network — see
   * src/lib/oauth/connections-handlers.ts. Null for rows written before this
   * column existed.
   */
  clientName: string | null
}

interface OauthGrantRow {
  userId: string
  clientId: string
  scope: string
  grantedAt: number
  clientName: string | null
}

function mapRow(row: OauthGrantRow): OauthGrant {
  return {
    userId: row.userId,
    clientId: row.clientId,
    scope: row.scope,
    grantedAt: row.grantedAt,
    clientName: row.clientName ?? null,
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * Normalise a redirect URI for the grant hash: an http loopback URI loses its
 * port (RFC 8252 §7.3 — native apps pick an ephemeral port, and
 * redirectUriAllowed() already accepts any port there). Anything else is kept
 * verbatim.
 */
function normalizeRedirectUri(uri: string): string {
  try {
    const url = new URL(uri)
    if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) {
      url.port = ''
      return url.toString()
    }
  } catch {
    // not a URL — hash it as given
  }
  return uri
}

/**
 * Collapse a client id (+ the redirect_uris it was consented with) to the key
 * this store uses.
 *
 * CIMD (absolute https client_id): `<full client_id>#<hash of normalized,
 * sorted redirect_uris>`. The full client_id pins the document URL; the
 * redirect_uris decide who receives the authorization code. A different
 * document URL, or the same document later advertising different
 * redirect_uris, gives a different key, so consent is asked again instead of
 * being inherited from the origin. Loopback http ports are stripped before
 * hashing, so a client that picks a random loopback port per login does not
 * re-prompt. Origin-only legacy rows never match and are deleted on
 * re-consent. Trusted origins (CIMD_TRUSTED_ORIGINS, e.g. chatgpt.com for
 * Codex) never reach this store. Static and DCR client ids are opaque
 * strings and are keyed verbatim.
 */
export function grantKeyFor(
  clientId: string,
  redirectUris: ReadonlyArray<string> = [],
): string {
  // An id with a `#` could spell a stored key, so it is hashed like a URL.
  if (!isCimdUrl(clientId) && !clientId.includes('#')) return clientId
  const digest = createHash('sha256')
    .update([...redirectUris].map(normalizeRedirectUri).sort().join('\n'))
    .digest('hex')
    .slice(0, 16)
  return `${clientId}#${digest}`
}

/** The client_id part of a grant key (fragment stripped). */
function baseClientId(keyOrId: string): string {
  const i = keyOrId.indexOf('#')
  return i === -1 ? keyOrId : keyOrId.slice(0, i)
}

export { appKeyFor }

/** The app of a stored grant key, a bare client_id or a legacy origin key. */
export function appKeyOfGrant(grantKey: string): string {
  return appKeyFor(baseClientId(grantKey))
}

/**
 * The one match of a user's refresh-token rows to an app: equality on `appKey`,
 * which issueTokens stores as appKeyFor(clientId). Revoke, the login cap and the
 * listing all select rows through this, so no one of them can read an id in a form
 * the others do not. Bind (userId, appKey) in that order.
 */
export const APP_ROWS_WHERE = `userId = ? AND appKey = ?`

/** Look up a user's existing grant for a client. Returns null if none exists. */
export function getGrant(
  userId: string,
  clientId: string,
  redirectUris: ReadonlyArray<string> = [],
): OauthGrant | null {
  const row = db
    .prepare(`SELECT * FROM "OauthGrant" WHERE userId = ? AND clientId = ?`)
    .get(userId, grantKeyFor(clientId, redirectUris)) as
    OauthGrantRow | undefined
  if (!row) return null
  return mapRow(row)
}

/**
 * Create or replace a user's grant for a client with the given scope.
 * Called on consent approval — replaces (rather than unions with) any prior
 * scope, so a fresh approval always reflects exactly what was just shown on
 * the consent screen and approved.
 */
export function upsertGrant(
  userId: string,
  clientId: string,
  scope: string,
  clientName: string | null = null,
  redirectUris: ReadonlyArray<string> = [],
): OauthGrant {
  const grantedAt = nowMs()
  const key = grantKeyFor(clientId, redirectUris)
  if (isCimdUrl(clientId)) {
    // Drop the legacy origin-keyed row: it no longer auto-approves anything,
    // and leaving it would show a duplicate in /settings/connections.
    db.prepare(
      `DELETE FROM "OauthGrant" WHERE userId = ? AND clientId = ?`,
    ).run(userId, new URL(clientId).origin)
  }
  db.prepare(
    `
    INSERT INTO "OauthGrant" (userId, clientId, scope, grantedAt, clientName)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(userId, clientId) DO UPDATE SET
      scope = excluded.scope,
      grantedAt = excluded.grantedAt,
      clientName = excluded.clientName
  `,
  ).run(userId, key, scope, grantedAt, clientName)
  return { userId, clientId: key, scope, grantedAt, clientName }
}

/** List all grants for a user (for the /settings/connections page). */
export function listGrants(userId: string): Array<OauthGrant> {
  const rows = db
    .prepare(
      `SELECT * FROM "OauthGrant" WHERE userId = ? ORDER BY grantedAt DESC`,
    )
    .all(userId) as unknown as Array<OauthGrantRow>
  return rows.map(mapRow)
}

/** Escape LIKE metacharacters so an origin is matched literally. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`)
}

/**
 * Revoke an app for a user: every consent row under its origin, every
 * OauthRefreshToken row of the app (APP_ROWS_WHERE) and every authorization
 * code of the app, so a revoked client gains no new token. The tokens it holds
 * for this user are refused from now on, and its sockets are closed. Idempotent:
 * revoking a non-existent grant is a success.
 */
export function revokeGrant(userId: string, clientId: string): void {
  // `clientId` may be a stored grant key (full client_id + '#hash'), a bare
  // client_id, or a legacy origin key. Revocation is origin-wide for CIMD
  // clients: every grant row and refresh token under the same origin goes.
  const key = appKeyOfGrant(clientId)
  const originPrefix = `${escapeLike(key)}/%`
  const codes = revokeCodesFor(userId, key)
  transaction(() => {
    const logins = db
      .prepare(`DELETE FROM "OauthRefreshToken" WHERE ${APP_ROWS_WHERE}`)
      .run(userId, key).changes
    const approvals = db
      .prepare(
        `DELETE FROM "OauthGrant"
          WHERE userId = ?
            AND (clientId = ? OR clientId LIKE ? ESCAPE '\\'
                 OR clientId LIKE ? ESCAPE '\\')`,
      )
      .run(userId, key, originPrefix, `${escapeLike(key)}#%`).changes
    // A row is written only for an app that had something, so the table cannot be
    // filled with made-up ids. A working token implies something here: /revoke,
    // a reused token and a replayed code end the tokens with the login
    // (tokens.ts), and the login limit leaves the newer logins in place.
    if (Number(logins) + Number(approvals) + codes > 0) {
      endAppTokens(userId, key)
    }
  })
  disconnectApp(userId, key)
}

/**
 * Whether an existing grant's scope covers every scope in `requested`.
 * Used by /authorize to decide whether a previously-approved client can skip
 * the consent prompt: same-or-narrower scope skips it, escalation
 * (requesting a scope not already granted) does not.
 */
export function scopeCovers(
  grantedScope: string,
  requested: Array<string>,
): boolean {
  const grantedSet = new Set(grantedScope.split(' ').filter(Boolean))
  return requested.every((s) => grantedSet.has(s))
}

/** Reset the grant store. For tests only. */
export function _resetGrantStoreForTests(): void {
  db.prepare(`DELETE FROM "OauthGrant"`).run()
}
