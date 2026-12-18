// src/lib/oauth/clients.ts
// Dynamic Client Registration (RFC 7591) store — the hardened, currently-
// dormant DCR fallback for non-CIMD MCP clients (see the OAUTH_ALLOW_DCR
// kill switch in src/routes/oauth/register.ts). Persisted in SQLite
// (OauthClient table, additive CREATE TABLE IF NOT EXISTS in
// src/data/schema-sql.ts).
//
// TRUST MODEL (security review BLOCKER fix, 2026-07-18): DCR rows are ALWAYS
// persisted with `trusted: false`. Earlier this store marked every
// DCR-registered client `trusted: true` (auto-approve + full scope, same as
// CIMD/first-party) on the theory that the /authorize login step was the
// real gate — but /authorize has no consent UI, so any attacker who
// registered a client via the open /register endpoint could get an
// authorization code silently issued and redirected to an attacker
// redirect_uri for any logged-in user (confused-deputy account takeover).
// /authorize (src/routes/authorize.ts) never auto-approves a client where
// `firstParty || trusted` is false — instead of refusing it outright, an
// untrusted DCR row is routed through a real consent screen
// (src/routes/oauth/consent.tsx) and only receives a code after the user
// explicitly approves it, recorded as a persisted OauthGrant
// (src/lib/oauth/grants.ts). Only the static first-party allowlist and
// origin-verified CIMD clients skip consent entirely.
// Orphan rows (registered but never actually used to complete an /authorize
// flow) are garbage-collected by sweepOrphanClients(), which also sweeps
// long-stale authorized rows (W6 fix) to bound table growth.

import { randomBytes } from 'node:crypto'
import { getOAuthConfig } from './config'
import type { OAuthClient } from './config'
import { db, nowMs, transaction } from '@/db'

/** Registered-but-never-authorized rows older than this are swept. */
const ORPHAN_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours

/**
 * Authorized DCR rows whose last /authorize completion is older than this
 * are swept too (W6 fix) — the original GC only ever deleted rows that were
 * NEVER authorized, so a client used once and then abandoned would live
 * forever. DCR now defaults to enabled (src/routes/oauth/register.ts), so
 * this bound matters in the common case, not just as defense in depth.
 */
const AUTHORIZED_STALE_TTL_MS = 90 * 24 * 60 * 60 * 1000 // 90 days

/** Registration runs the orphan sweep at most this often (it scans the grant and token tables). */
const SWEEP_MIN_INTERVAL_MS = 60_000
/** A refresh stamps its client's lastAuthorizedAt at most this often. */
const TOUCH_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000

/**
 * Most never-used DCR rows kept. A registration beyond it evicts the oldest
 * unused row, so a flood pushes out only other unused registrations and a new
 * client is never refused.
 */
export const MAX_UNUSED_CLIENTS = 1000

/**
 * Most never-used rows ever stored. Above it the oldest unused rows are evicted
 * whatever their age, so the table and its size stay bounded however many
 * networks register. Only a flood past this ceiling can evict a client that is
 * still on its way through consent.
 */
export const HARD_MAX_UNUSED_CLIENTS = 5000

/**
 * While the table holds at most HARD_MAX_UNUSED_CLIENTS, a row younger than this,
 * or first opened at /authorize within it, is not evicted: a client still on its
 * way through login and consent keeps its registration however many newer ones
 * arrive. The consent request itself lives 5 minutes.
 */
export const EVICTION_MIN_AGE_MS = 30 * 60 * 1000

/**
 * A WHERE clause (one `?`: the JSON array of static client ids, see
 * staticClientIdsJson) that matches the grants and tokens of a removed DCR client.
 * An id with an OauthClient row's shape (see registerClient: 32 lowercase hex
 * characters) and no row is left over from one. Open-CIMD grants are stored under
 * the client's origin and static clients under their configured id, so neither
 * matches.
 */
const REMOVED_DCR_CLIENT_WHERE = `clientId NOT IN (SELECT clientId FROM "OauthClient")
  AND length(clientId) = 32 AND clientId NOT GLOB '*[^0-9a-f]*'
  AND clientId NOT IN (SELECT value FROM json_each(?))`

/** The configured static client ids as a JSON array, bound to REMOVED_DCR_CLIENT_WHERE. */
function staticClientIdsJson(): string {
  return JSON.stringify(getOAuthConfig().clients.map((c) => c.clientId))
}

/**
 * Rows no one has used: never authorized. A grant is written together with
 * lastAuthorizedAt (see approveConsentHandler), and a refresh token only exists
 * after an authorization code, which needs either that consent or an existing
 * grant (so lastAuthorizedAt is already set). lastAuthorizedAt alone therefore
 * says "no grant and no token" and costs one index scan.
 */
const UNUSED_CLIENT_WHERE = `lastAuthorizedAt IS NULL`

export interface RegisterClientInput {
  redirectUris: Array<string>
  clientName?: string
  grantTypes?: Array<string>
  responseTypes?: Array<string>
  scope?: string
  softwareId?: string
}

export interface RegisteredClient extends OAuthClient {
  clientIdIssuedAt: number
  grantTypes: Array<string>
  responseTypes: Array<string>
  scope?: string
  tokenEndpointAuthMethod: string
  softwareId?: string
}

interface OauthClientRow {
  clientId: string
  redirectUris: string
  clientName: string | null
  grantTypes: string
  responseTypes: string
  scope: string | null
  tokenEndpointAuthMethod: string
  softwareId: string | null
  trusted: number
  lastAuthorizedAt: number | null
  lastSeenAt: number | null
  createdAt: number
}

function mapRow(row: OauthClientRow): RegisteredClient {
  return {
    clientId: row.clientId,
    redirectUris: JSON.parse(row.redirectUris) as Array<string>,
    name: row.clientName ?? row.clientId,
    firstParty: false,
    trusted: row.trusted === 1,
    clientIdIssuedAt: row.createdAt,
    grantTypes: JSON.parse(row.grantTypes) as Array<string>,
    responseTypes: JSON.parse(row.responseTypes) as Array<string>,
    scope: row.scope ?? undefined,
    tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
    softwareId: row.softwareId ?? undefined,
  }
}

/**
 * Register a new public (no client_secret), PKCE-only DCR client.
 * `redirectUris` must already be validated by the caller (see
 * src/routes/oauth/register.ts, which uses redirectUriAllowed()'s
 * non-loopback-http rejection before calling this).
 */
export function registerClient(input: RegisterClientInput): RegisteredClient {
  sweepOrphanClientsAtMostOncePerMinute()
  evictOldestUnusedClients(MAX_UNUSED_CLIENTS - 1)

  const clientId = randomBytes(16).toString('hex')
  const createdAt = nowMs()
  const grantTypes = input.grantTypes ?? ['authorization_code', 'refresh_token']
  const responseTypes = input.responseTypes ?? ['code']

  db.prepare(
    `
    INSERT INTO "OauthClient"
      (clientId, redirectUris, clientName, grantTypes, responseTypes, scope, tokenEndpointAuthMethod, softwareId, trusted, lastAuthorizedAt, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, 'none', ?, 0, NULL, ?)
  `,
  ).run(
    clientId,
    JSON.stringify(input.redirectUris),
    input.clientName ?? null,
    JSON.stringify(grantTypes),
    JSON.stringify(responseTypes),
    input.scope ?? null,
    input.softwareId ?? null,
    createdAt,
  )

  return {
    clientId,
    redirectUris: input.redirectUris,
    name: input.clientName ?? clientId,
    firstParty: false,
    trusted: false,
    clientIdIssuedAt: createdAt,
    grantTypes,
    responseTypes,
    scope: input.scope,
    tokenEndpointAuthMethod: 'none',
    softwareId: input.softwareId,
  }
}

/**
 * Delete the oldest unused rows (see UNUSED_CLIENT_WHERE) until at most <keep>
 * remain, skipping rows younger than EVICTION_MIN_AGE_MS or first opened at
 * /authorize within it, then, if more than HARD_MAX_UNUSED_CLIENTS - 1 remain,
 * the oldest of any age. Rows that completed authorization are never deleted here.
 */
function evictOldestUnusedClients(keep: number): void {
  const countUnused = () =>
    (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM "OauthClient" WHERE ${UNUSED_CLIENT_WHERE}`,
        )
        .get() as { n: number }
    ).n
  transaction(() => {
    const n = countUnused()
    if (n <= keep) return
    const cutoff = nowMs() - EVICTION_MIN_AGE_MS
    db.prepare(
      `DELETE FROM "OauthClient" WHERE clientId IN (
         SELECT clientId FROM "OauthClient"
         WHERE ${UNUSED_CLIENT_WHERE} AND createdAt < ?
           AND (lastSeenAt IS NULL OR lastSeenAt < ?)
         ORDER BY createdAt ASC, rowid ASC LIMIT ?)`,
    ).run(cutoff, cutoff, n - keep)
    const over = countUnused() - (HARD_MAX_UNUSED_CLIENTS - 1)
    if (over <= 0) return
    db.prepare(
      `DELETE FROM "OauthClient" WHERE clientId IN (
         SELECT clientId FROM "OauthClient"
         WHERE ${UNUSED_CLIENT_WHERE}
         ORDER BY createdAt ASC, rowid ASC LIMIT ?)`,
    ).run(over)
  })
}

/**
 * Note that a client was opened at /authorize, so eviction leaves it alone for
 * EVICTION_MIN_AGE_MS. The time is stamped once and never refreshed, so a client
 * cannot keep its row alive by being opened again. No-op for any id without a row
 * (CIMD and static clients).
 */
export function markSeen(clientId: string): void {
  db.prepare(
    `UPDATE "OauthClient" SET lastSeenAt = ? WHERE clientId = ? AND lastSeenAt IS NULL`,
  ).run(nowMs(), clientId)
}

/** Look up a DCR-registered client by clientId. Returns null if not found. */
export function getClient(clientId: string): OAuthClient | null {
  const row = db
    .prepare(`SELECT * FROM "OauthClient" WHERE clientId = ?`)
    .get(clientId) as OauthClientRow | undefined
  if (!row) return null
  return mapRow(row)
}

/**
 * Mark a DCR client as having completed at least one /authorize flow.
 * No-op (0 rows affected) if clientId doesn't match any OauthClient row —
 * safe to call unconditionally from /authorize for every clientId, including
 * CIMD/static clients that never have a row.
 */
export function markAuthorized(clientId: string): void {
  db.prepare(
    `UPDATE "OauthClient" SET lastAuthorizedAt = ? WHERE clientId = ?`,
  ).run(nowMs(), clientId)
}

/**
 * Delete stale DCR client rows, in two categories (W6 fix):
 *   1. Never-authorized ("orphan") rows older than ORPHAN_TTL_MS.
 *   2. Authorized rows whose last /authorize completion is older than
 *      AUTHORIZED_STALE_TTL_MS — the original version of this function only
 *      swept category 1, so a client that was used once and then abandoned
 *      would occupy a row forever, letting the table grow unbounded.
 * Also deletes the OauthGrant and OauthRefreshToken rows of removed DCR clients
 * (S4 fix): nothing else ever deletes a grant except revokeGrant()
 * (user-initiated), so reaping a client row here without also reaping its grant
 * left /settings/connections listing dead clients by raw hex clientId forever
 * (src/lib/oauth/connections-handlers.ts falls back to the raw clientId when
 * resolveClient() can't find the row), and a token left behind outlives the
 * grant a user could revoke. Only ids shaped like a DCR client id are removed
 * (REMOVED_DCR_CLIENT_WHERE, a predicate on the id): open-CIMD grants are stored under the client's
 * origin (grants.ts grantKeyFor) and have no OauthClient row, and they stay.
 * Lazy-invoked on every register() call (mirrors the opportunistic sweep
 * pattern in tokens.ts).
 */
export function sweepOrphanClients(): void {
  const now = nowMs()
  transaction(() => {
    db.prepare(
      `DELETE FROM "OauthClient" WHERE lastAuthorizedAt IS NULL AND createdAt < ?`,
    ).run(now - ORPHAN_TTL_MS)
    db.prepare(
      `DELETE FROM "OauthClient" WHERE lastAuthorizedAt IS NOT NULL AND lastAuthorizedAt < ?`,
    ).run(now - AUTHORIZED_STALE_TTL_MS)
    const staticIds = staticClientIdsJson()
    db.prepare(
      `DELETE FROM "OauthRefreshToken" WHERE ${REMOVED_DCR_CLIENT_WHERE}`,
    ).run(staticIds)
    db.prepare(
      `DELETE FROM "OauthGrant" WHERE ${REMOVED_DCR_CLIENT_WHERE}`,
    ).run(staticIds)
  })
}

let lastSweepAt = 0

/**
 * The sweep scans the grant and token tables, so registration runs it once a minute
 * at most. A clock that stepped back (now < lastSweepAt) runs it again at once, so
 * the throttle cannot hold for the length of the step.
 */
function sweepOrphanClientsAtMostOncePerMinute(): void {
  const now = nowMs()
  if (now - lastSweepAt < SWEEP_MIN_INTERVAL_MS && now >= lastSweepAt) return
  sweepOrphanClients()
  lastSweepAt = now
}

/**
 * A refresh by a DCR client counts as use: stamp lastAuthorizedAt at most once a
 * day, so a client that only refreshes is not swept as stale after 90 days.
 */
export function touchAuthorized(clientId: string): void {
  const now = nowMs()
  db.prepare(
    `UPDATE "OauthClient" SET lastAuthorizedAt = ? WHERE clientId = ? AND lastAuthorizedAt < ?`,
  ).run(now, clientId, now - TOUCH_MIN_INTERVAL_MS)
}

/** Reset the DCR client store. For tests only. */
export function _resetClientStoreForTests(): void {
  lastSweepAt = 0
  db.prepare(`DELETE FROM "OauthClient"`).run()
}
