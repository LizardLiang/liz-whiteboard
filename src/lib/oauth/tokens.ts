// src/lib/oauth/tokens.ts
// JWT access token and refresh token issuance
//
// ACCESS TOKEN:  RS256-signed JWT
//   iss = AS issuer URL
//   aud = MCP resource URI (RFC 8707 audience binding)
//   sub = User.id (liz-whiteboard user ID)
//   scope = granted scopes
//   exp = now + accessTokenTtl (default 1 hr)
//   iat, nbf = now
//   kid (in JWK header) = signing key ID
//
// REFRESH TOKEN: v1.<familyId>.<generation>.<mac>, one OauthRefreshToken row
// per login (a "family", keyed by chainKey(familyId)).
//   mac = HMAC-SHA256(refresh key, familyId + "." + generation), see refresh-key.ts.
//   The row holds the family's current generation. Rotating a token moves the
//   row to the next generation; no row is kept for a used token, and the token
//   of any generation is recomputed from the family id, so nothing is stored per
//   token.
//     generation == current   -> rotate: the row moves to generation + 1
//     generation <  current   -> the token was used before: inside the grace
//                                window (below) it is answered with the current
//                                token, outside it the family is revoked (reuse
//                                of a stolen token)
//     generation >  current, or a wrong mac, or no row -> invalid
//   Reuse detection lasts as long as the row does, however many times the family
//   has rotated. A family also ends MAX_FAMILY_LIFETIME_MS after it was created,
//   whatever its refresh expiry, so no stolen family lives for ever.
//   The row also keeps appKey (appKeyFor(clientId)); revoke, the per-app cap and
//   the Settings listing select rows by equality on it (APP_ROWS_WHERE).
//
// LEGACY TOKENS: before this format a refresh token was a random string stored by
//   its hash, one row per token (gen IS NULL). Such a row is still accepted until
//   its own expiry. Its first rotation marks the row rotated (kept until it
//   expires, so replaying it is still detected) and starts the family's chain row.
//
// IDEMPOTENT-REPLAY GRACE WINDOW (oauth-refresh-rotation-race):
//   Legitimate clients can replay an already-rotated token by benign accident, e.g.
//   the Codex CLI's cross-process file lock does not cover its OS-keyring backend
//   (openai/codex#33540): a losing concurrent process re-sends a stale credential
//   moments after a winner rotated it. A token of a generation superseded within
//   ROTATION_GRACE_MS is answered with the family's current refresh token (the
//   same one the winner got) and a new access token, in any process, from the
//   row alone. The row remembers the time each generation was superseded, so every
//   generation has its own full window and none is answered later than that.

import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto'
import { SignJWT } from 'jose'
import { getSigningKeyPair } from './keys'
import { APP_ROWS_WHERE, appKeyFor } from './grants'
import {
  TOKEN_VERSION_CLAIM,
  appClaims,
  appVersionOf,
  endAppTokens,
  tokenVersionOf,
} from './token-version'
import { getRefreshKey } from './refresh-key'
import type { OAuthConfig } from './config'
import { hashOpaqueToken } from '@/lib/auth/opaque-token'
import { disconnectApp } from '@/lib/auth/socket-registry'
import { db, nowMs, transaction } from '@/db'

export interface AccessTokenResult {
  accessToken: string
  tokenType: 'Bearer'
  expiresIn: number
  refreshToken: string
  scope: string
}

// Internal row type for OauthRefreshToken SELECT results.
interface RefreshTokenRow {
  tokenHash: string
  familyId: string
  userId: string
  clientId: string
  scope: string
  resource: string
  rotated: number
  rotatedAt: number | null
  expiresAt: number
  createdAt: number
  /** Current generation of a family's chain row; null on a legacy row. */
  gen: number | null
  /**
   * JSON `[[generation, supersededAt], ...]`: the generations this row moved past
   * within the last ROTATION_GRACE_MS, each with the time it was superseded.
   */
  superseded: string | null
  /** When the family began; the 90-day limit counts from here. */
  familyCreatedAt: number | null
  /** The app this login belongs to, appKeyFor(clientId); rows are matched by equality on it. */
  appKey: string | null
  /** The user's token version, read by the same statement as the row. */
  tokenVersion: number
  /** The app's version for this user, read the same way; null until a disconnect. */
  appVersion: number | null
}

const ROW_COLUMNS = `tokenHash, familyId, userId, clientId, scope, resource, rotated, rotatedAt, expiresAt, createdAt, gen, superseded, familyCreatedAt, appKey,
  (SELECT "tokenVersion" FROM "User" WHERE "User"."id" = "OauthRefreshToken".userId) AS tokenVersion,
  (SELECT "version" FROM "OauthAppVersion" AS v WHERE v."userId" = "OauthRefreshToken".userId AND v."appKey" = "OauthRefreshToken".appKey) AS appVersion`

/**
 * How long after a rotation a replay of the superseded token is treated as a
 * benign concurrency race rather than theft. Long enough to absorb a losing
 * concurrent request from the same legitimate client, far too short to help an
 * attacker who captured the token separately.
 */
export const ROTATION_GRACE_MS = 10_000

/** A login family ends this long after it began, however often it refreshes. */
export const MAX_FAMILY_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000

/**
 * Most live logins kept per user and app (a CIMD app is its origin). A 51st login
 * ends the oldest, so an approved app cannot grow the table without bound.
 * Several devices share one client id (the static mcp-claude), hence 50.
 */
export const MAX_FAMILIES_PER_USER_CLIENT = 50

/**
 * Most superseded generations a row remembers. The family limiter's window is
 * fixed, so the end of one window and the start of the next let twice its limit of
 * rotations land inside one 10 s grace window; 64 keeps every one of them (a test
 * ties the two numbers).
 */
export const MAX_SUPERSEDED = 64

const EXPIRED_SWEEP_MIN_INTERVAL_MS = 60_000

const TOKEN_PREFIX = 'v1.'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const GEN_RE = /^(0|[1-9][0-9]{0,8})$/

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

/** The primary key of a family's chain row. A legacy key is a 64-char hex hash. */
function chainKey(familyId: string): string {
  return `family:${familyId}`
}

function macFor(familyId: string, gen: number): Buffer {
  return createHmac('sha256', getRefreshKey())
    .update(`${familyId}.${gen}`)
    .digest()
}

/** The refresh token of one generation of a family. */
function refreshTokenFor(familyId: string, gen: number): string {
  return `${TOKEN_PREFIX}${familyId}.${gen}.${macFor(familyId, gen).toString('base64url')}`
}

/** The family and generation a token names, or null unless its mac checks out. */
function parseRefreshToken(
  token: string,
): { familyId: string; gen: number } | null {
  if (!token.startsWith(TOKEN_PREFIX)) return null
  const parts = token.slice(TOKEN_PREFIX.length).split('.')
  if (parts.length !== 3) return null
  const [familyId, genText] = parts
  if (!UUID_RE.test(familyId) || !GEN_RE.test(genText)) return null
  const gen = Number(genText)
  // The whole token is compared with the one canonical token for this family and
  // generation, so padding, `+/` and stray characters in the mac do not decode to it.
  const expected = Buffer.from(refreshTokenFor(familyId, gen))
  const given = Buffer.from(token)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return null
  }
  return { familyId, gen }
}

/**
 * The generations a row moved past inside the grace window, with their times.
 * The window is measured either way from now: a clock stepped back (NTP) must not
 * turn a straggler of the last seconds into theft, and a time far ahead is dropped.
 */
function supersededOf(
  row: RefreshTokenRow,
  now: number,
): Array<[number, number]> {
  if (!row.superseded) return []
  try {
    const parsed = JSON.parse(row.superseded) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (e): e is [number, number] =>
        Array.isArray(e) &&
        Number.isInteger(e[0]) &&
        typeof e[1] === 'number' &&
        Math.abs(now - e[1]) <= ROTATION_GRACE_MS,
    )
  } catch {
    return []
  }
}

function expiryFor(
  familyCreatedAt: number,
  now: number,
  config: OAuthConfig,
): number {
  return Math.min(
    now + config.refreshTokenTtl * 1000,
    familyCreatedAt + MAX_FAMILY_LIFETIME_MS,
  )
}

function selectRow(key: string): RefreshTokenRow | undefined {
  return db
    .prepare(
      `SELECT ${ROW_COLUMNS} FROM "OauthRefreshToken" WHERE tokenHash = ?`,
    )
    .get(key) as RefreshTokenRow | undefined
}

function deleteFamily(familyId: string): void {
  db.prepare(`DELETE FROM "OauthRefreshToken" WHERE familyId = ?`).run(familyId)
}

/**
 * End a login before its time (/revoke, a reused token, a replayed code): its
 * rows go, and so do the access tokens of that user and app, so an app that left
 * Settings can do nothing more. The user's other logins of the app renew with
 * their refresh tokens. A family that has no row any more ends nothing, so an old
 * token or code sent again and again cannot keep cutting a user off.
 */
function endLogin(familyId: string): boolean {
  const row = db
    .prepare(
      `SELECT userId, clientId, appKey FROM "OauthRefreshToken" WHERE familyId = ? LIMIT 1`,
    )
    .get(familyId) as
    { userId: string; clientId: string; appKey: string | null } | undefined
  if (!row) return false
  const appKey = row.appKey ?? appKeyFor(row.clientId)
  transaction(() => {
    deleteFamily(familyId)
    endAppTokens(row.userId, appKey)
  })
  disconnectApp(row.userId, appKey)
  return true
}

let lastExpiredSweepAt = 0

/** Delete expired rows, at most once a minute (expired rows are never read for reuse). */
function sweepExpiredAtMostOncePerMinute(): void {
  const now = nowMs()
  if (
    now - lastExpiredSweepAt < EXPIRED_SWEEP_MIN_INTERVAL_MS &&
    now >= lastExpiredSweepAt
  ) {
    return
  }
  db.prepare(`DELETE FROM "OauthRefreshToken" WHERE expiresAt < ?`).run(now)
  lastExpiredSweepAt = now
}

/**
 * Sign a fresh RS256 access token bound to the given grant attributes.
 * `tokenVersion` and `appVersion` are the ones read with the code or refresh
 * token being spent, so a password reset or a disconnect during the signing
 * still ends the token. It never outlives `loginExpiresAt` (ms), the time its
 * login leaves the database and so leaves Settings.
 */
async function signAccessToken(
  params: {
    userId: string
    scope: string
    resource: string
    tokenVersion: number
    appKey: string
    appVersion: number
  },
  loginExpiresAt: number,
  config: OAuthConfig,
): Promise<{ accessToken: string; expiresIn: number }> {
  const { kid, privateKey } = await getSigningKeyPair()
  const now = Math.floor(Date.now() / 1000)
  const exp = Math.min(
    now + config.accessTokenTtl,
    Math.floor(loginExpiresAt / 1000),
  )

  const accessToken = await new SignJWT({
    sub: params.userId,
    scope: params.scope,
    [TOKEN_VERSION_CLAIM]: params.tokenVersion,
    ...appClaims({ key: params.appKey, version: params.appVersion }),
  })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer(config.issuer)
    .setAudience(params.resource)
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(exp)
    .sign(privateKey)
  return { accessToken, expiresIn: Math.max(0, exp - now) }
}

async function resultFor(
  row: RefreshTokenRow,
  refreshToken: string,
  loginExpiresAt: number,
  config: OAuthConfig,
): Promise<AccessTokenResult> {
  // A row with no app key is read by the key its client_id has.
  const appKey = row.appKey ?? appKeyFor(row.clientId)
  const appVersion =
    row.appKey === null
      ? appVersionOf(row.userId, appKey)
      : (row.appVersion ?? 0)
  const sign = (version: number) =>
    signAccessToken(
      { ...row, appKey, appVersion: version },
      loginExpiresAt,
      config,
    )
  const versionBefore = appVersionOf(row.userId, appKey)
  let signed = await sign(appVersion)
  // Another login of the app ended while this was signed, and this one stayed:
  // sign again, or the user's device gets a token that is already refused.
  const current = appVersionOf(row.userId, appKey)
  if (current !== versionBefore && selectRow(chainKey(row.familyId))) {
    signed = await sign(current)
  }
  return {
    ...signed,
    tokenType: 'Bearer',
    refreshToken,
    scope: row.scope,
  }
}

// ---------------------------------------------------------------------------
// What a presented refresh token is
// ---------------------------------------------------------------------------

type Presented =
  /** Nothing to rotate or revoke: unknown, forged, expired, or issued to another client. */
  | { kind: 'invalid' }
  /** The current token of a live family. */
  | { kind: 'live'; row: RefreshTokenRow }
  /** A token superseded inside the grace window: answered with the current one. */
  | { kind: 'replay'; row: RefreshTokenRow; currentGen: number }
  /** A token used before and outside the grace window: theft. */
  | { kind: 'reuse'; row: RefreshTokenRow }

/**
 * The one place that decides what a refresh token is. rotateRefreshToken acts on
 * the answer and peekRefreshToken reports it, so what /token counts is exactly
 * what is rotated.
 */
function presentedToken(
  token: string,
  clientId: string,
  now: number,
): Presented {
  const parsed = parseRefreshToken(token)
  if (parsed) {
    const row = selectRow(chainKey(parsed.familyId))
    if (!row || row.gen === null) return { kind: 'invalid' }
    if (row.expiresAt < now) return { kind: 'invalid' }
    if (
      row.familyCreatedAt !== null &&
      row.familyCreatedAt + MAX_FAMILY_LIFETIME_MS < now
    ) {
      return { kind: 'invalid' }
    }
    if (parsed.gen > row.gen) return { kind: 'invalid' }
    if (parsed.gen === row.gen) {
      return row.clientId === clientId
        ? { kind: 'live', row }
        : { kind: 'invalid' }
    }
    const inGrace = supersededOf(row, now).some(([gen]) => gen === parsed.gen)
    return inGrace && row.clientId === clientId
      ? { kind: 'replay', row, currentGen: row.gen }
      : { kind: 'reuse', row }
  }
  if (token.startsWith(TOKEN_PREFIX) || token.includes('.')) {
    return { kind: 'invalid' }
  }

  // Legacy token: a random string stored by its hash.
  const row = selectRow(hashOpaqueToken(token))
  if (!row || row.gen !== null) return { kind: 'invalid' }
  if (row.rotated === 1) {
    const chain = selectRow(chainKey(row.familyId))
    const inGrace =
      row.rotatedAt !== null &&
      Math.abs(now - row.rotatedAt) <= ROTATION_GRACE_MS
    if (chain && chain.gen !== null && inGrace && row.clientId === clientId) {
      return { kind: 'replay', row: chain, currentGen: chain.gen }
    }
    return { kind: 'reuse', row }
  }
  if (row.expiresAt < now || row.clientId !== clientId) {
    return { kind: 'invalid' }
  }
  return { kind: 'live', row }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Issue an RS256 access token + refresh token for the given user/grant, and start
 * a new login family for it (the chain row). The caller may choose the family id,
 * so it can record which login a code produced before the row exists, and passes
 * the token and app versions it read when it spent the code (else they are read
 * here, before anything is awaited). A password reset or a disconnect since then
 * leaves no row, so the refresh token returned here rotates into nothing.
 *
 * `opts.voided` says whether the code behind this login was ended by one of those
 * or by its own replay. When it was not and the app's version moved, another
 * login of the app ended meanwhile: the access token is signed again, and this
 * login is stored.
 */
export async function issueTokens(
  params: {
    userId: string
    clientId: string
    scope: string
    resource: string
    tokenVersion?: number
    appVersion?: number
  },
  config: OAuthConfig,
  familyId: string = randomUUID(),
  opts: { voided?: () => boolean } = {},
): Promise<AccessTokenResult> {
  // One app is one app key: a CIMD app is its origin, whatever path each login's
  // client_id carries (the same key /settings/connections revokes by).
  const appKey = appKeyFor(params.clientId)
  const tokenVersion = params.tokenVersion ?? tokenVersionOf(params.userId)
  let appVersion = params.appVersion ?? appVersionOf(params.userId, appKey)
  const now = nowMs()
  let signed: { accessToken: string; expiresIn: number }
  let outdated = false
  do {
    signed = await signAccessToken(
      {
        userId: params.userId,
        scope: params.scope,
        resource: params.resource,
        tokenVersion,
        appKey,
        appVersion,
      },
      expiryFor(now, now, config),
      config,
    )
    outdated = transaction(() => {
      // Read with the insert: a reset or a disconnect deletes the rows that exist
      // when it runs.
      if (tokenVersionOf(params.userId) !== tokenVersion) return false
      const current = appVersionOf(params.userId, appKey)
      if (current !== appVersion) {
        if (!opts.voided || opts.voided()) return false
        appVersion = current
        return true
      }
      db.prepare(
        `
        INSERT INTO "OauthRefreshToken"
          (tokenHash, familyId, userId, clientId, scope, resource, rotated, expiresAt, createdAt, gen, superseded, familyCreatedAt, appKey)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 0, '[]', ?, ?)
      `,
      ).run(
        chainKey(familyId),
        familyId,
        params.userId,
        params.clientId,
        params.scope,
        params.resource,
        expiryFor(now, now, config),
        now,
        now,
        appKey,
      )
      // The oldest families beyond the cap end here, so one app cannot pile up rows.
      db.prepare(
        `DELETE FROM "OauthRefreshToken" WHERE familyId IN (
           SELECT familyId FROM "OauthRefreshToken"
           WHERE ${APP_ROWS_WHERE} AND gen IS NOT NULL
           ORDER BY familyCreatedAt DESC, rowid DESC LIMIT -1 OFFSET ?)`,
      ).run(params.userId, appKey, MAX_FAMILIES_PER_USER_CLIENT)
      return false
    })
  } while (outdated)
  sweepExpiredAtMostOncePerMinute()

  return {
    ...signed,
    tokenType: 'Bearer',
    refreshToken: refreshTokenFor(familyId, 0),
    scope: params.scope,
  }
}

/**
 * Consume a refresh token (rotation):
 *   - the current token of a family moves the family to its next generation and
 *     is answered with the new token and a new access token;
 *   - a token of a superseded generation inside the grace window is answered with
 *     the family's current token;
 *   - a token of a superseded generation outside it is reuse: the whole family is
 *     revoked and null is returned.
 *
 * @param refreshToken  The token string as returned to the client.
 * @param clientId      client_id from the token request (RFC 6749 §10.4 binding).
 * @param config        OAuth config.
 * @param opts.validOnArrival  peekRefreshToken answered 'live' or 'replay' when
 *   this request arrived. The caller's own wait since then (a client document
 *   fetch) does not turn that token into reuse: it is answered from the grace
 *   window.
 * @returns New AccessTokenResult, or null if the token is invalid/expired/stolen.
 */
export async function rotateRefreshToken(
  refreshToken: string,
  clientId: string,
  config: OAuthConfig,
  opts: { validOnArrival?: boolean } = {},
): Promise<AccessTokenResult | null> {
  const now = nowMs()
  sweepExpiredAtMostOncePerMinute()
  let presented = presentedToken(refreshToken, clientId, now)
  if (presented.kind === 'reuse' && opts.validOnArrival) {
    const chain = selectRow(chainKey(presented.row.familyId))
    if (chain && chain.gen !== null && chain.clientId === clientId) {
      presented = { kind: 'replay', row: chain, currentGen: chain.gen }
    }
  }

  if (presented.kind === 'invalid') {
    return expiredRowCleanup(refreshToken, now)
  }

  if (presented.kind === 'reuse') {
    console.warn(
      `[oauth] REUSE DETECTED family=${presented.row.familyId} userId=${presented.row.userId} clientId=${clientId}`,
    )
    endLogin(presented.row.familyId)
    return null
  }

  if (presented.kind === 'replay') {
    const { row, currentGen } = presented
    return resultFor(
      row,
      refreshTokenFor(row.familyId, currentGen),
      row.expiresAt,
      config,
    )
  }

  const row = presented.row
  if (row.gen === null) return rotateLegacy(row, now, config)

  const nextGen = row.gen + 1
  // Each generation is answered for ROTATION_GRACE_MS from the moment it was
  // superseded, whatever rotated after it; entries older than that are dropped.
  const superseded = [...supersededOf(row, now), [row.gen, now]].slice(
    -MAX_SUPERSEDED,
  )
  const expiresAt = expiryFor(row.familyCreatedAt ?? row.createdAt, now, config)
  db.prepare(
    `UPDATE "OauthRefreshToken"
        SET gen = ?, superseded = ?, expiresAt = ?
      WHERE tokenHash = ?`,
  ).run(nextGen, JSON.stringify(superseded), expiresAt, row.tokenHash)
  return resultFor(
    row,
    refreshTokenFor(row.familyId, nextGen),
    expiresAt,
    config,
  )
}

/** An expired token's row is deleted when the token is presented. */
function expiredRowCleanup(token: string, now: number): null {
  const parsed = parseRefreshToken(token)
  if (parsed) {
    const row = selectRow(chainKey(parsed.familyId))
    if (row && row.expiresAt < now) deleteFamily(parsed.familyId)
    return null
  }
  if (token.includes('.')) return null
  const row = selectRow(hashOpaqueToken(token))
  if (row && row.gen === null && row.rotated === 0 && row.expiresAt < now) {
    db.prepare(`DELETE FROM "OauthRefreshToken" WHERE tokenHash = ?`).run(
      row.tokenHash,
    )
  }
  return null
}

/**
 * The first rotation of a legacy token: the row is marked rotated (and kept until
 * it expires, so a replay of the token is still seen) and the family continues as
 * a chain row, whose first generation is 1.
 */
async function rotateLegacy(
  row: RefreshTokenRow,
  now: number,
  config: OAuthConfig,
): Promise<AccessTokenResult> {
  const familyCreatedAt = row.createdAt
  transaction(() => {
    db.prepare(
      `UPDATE "OauthRefreshToken" SET rotated = 1, rotatedAt = ? WHERE tokenHash = ?`,
    ).run(now, row.tokenHash)
    db.prepare(
      `
      INSERT INTO "OauthRefreshToken"
        (tokenHash, familyId, userId, clientId, scope, resource, rotated, expiresAt, createdAt, gen, superseded, familyCreatedAt, appKey)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 1, '[]', ?, ?)
    `,
    ).run(
      chainKey(row.familyId),
      row.familyId,
      row.userId,
      row.clientId,
      row.scope,
      row.resource,
      expiryFor(familyCreatedAt, now, config),
      now,
      familyCreatedAt,
      row.appKey ?? appKeyFor(row.clientId),
    )
  })
  return resultFor(
    row,
    refreshTokenFor(row.familyId, 1),
    expiryFor(familyCreatedAt, now, config),
    config,
  )
}

/**
 * What rotateRefreshToken would do with this token, by one indexed lookup: the
 * family and user of a token that would rotate ('live'), be answered from the
 * grace window ('replay'), or revoke its family ('reuse'); null when it is
 * invalid. The /token limiters count against the owner this returns, which a
 * caller can only name by holding a valid token ('live' counts per user and app
 * too; 'replay' only per login).
 */
export function peekRefreshToken(
  token: string,
  clientId: string,
): {
  kind: 'live' | 'replay' | 'reuse'
  familyId: string
  userId: string
  /** The resource (audience) the login was granted for. */
  resource: string
} | null {
  const presented = presentedToken(token, clientId, nowMs())
  if (presented.kind === 'invalid') return null
  return {
    kind: presented.kind,
    familyId: presented.row.familyId,
    userId: presented.row.userId,
    resource: presented.row.resource,
  }
}

/** End the login of a family (auth-code replay, RFC 6749 §4.1.2). */
export function revokeRefreshFamily(familyId: string): void {
  endLogin(familyId)
}

/**
 * Revoke all tokens in a refresh token's family (RFC 7009), whichever generation
 * of the chain is presented. No-op if the token is unknown or its mac is wrong.
 * Validates client_id binding. Returns true if a family was found and revoked.
 * Callers MUST return HTTP 200 regardless (RFC 7009 §2.2 — no oracle).
 */
export function revokeRefreshToken(token: string, clientId: string): boolean {
  const parsed = parseRefreshToken(token)
  const key = parsed
    ? chainKey(parsed.familyId)
    : token.includes('.')
      ? null
      : hashOpaqueToken(token)
  if (key === null) return false
  const row = selectRow(key)
  if (!row) return false
  if (row.clientId !== clientId) return false

  return endLogin(row.familyId)
}

/**
 * The clients a user holds refresh tokens for: one entry per app (the app key;
 * a CIMD app is its origin), with the scope and the time of the oldest family.
 * /settings/connections lists the ones that have no consent grant (first-party
 * clients), so the user can end them.
 */
export function listRefreshClients(
  userId: string,
): Array<{ clientId: string; scope: string; since: number }> {
  return db
    .prepare(
      `SELECT appKey AS clientId, MAX(scope) AS scope, MIN(COALESCE(familyCreatedAt, createdAt)) AS since
         FROM "OauthRefreshToken"
        WHERE userId = ? AND expiresAt >= ? AND appKey IS NOT NULL
        GROUP BY appKey
        ORDER BY since DESC`,
    )
    .all(userId, nowMs()) as unknown as Array<{
    clientId: string
    scope: string
    since: number
  }>
}

/**
 * Store a legacy-format refresh token (a random string kept by its hash), as the
 * server issued before the chain format. For tests only.
 */
export function _insertLegacyRefreshTokenForTests(
  params: { userId: string; clientId: string; scope: string; resource: string },
  config: OAuthConfig,
  familyId: string = randomUUID(),
): string {
  const raw = randomBytes(32).toString('base64url')
  const now = nowMs()
  db.prepare(
    `
    INSERT INTO "OauthRefreshToken"
      (tokenHash, familyId, userId, clientId, scope, resource, rotated, expiresAt, createdAt, appKey)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
  `,
  ).run(
    hashOpaqueToken(raw),
    familyId,
    params.userId,
    params.clientId,
    params.scope,
    params.resource,
    now + config.refreshTokenTtl * 1000,
    now,
    appKeyFor(params.clientId),
  )
  return raw
}

/** Reset refresh token store (for testing only). */
export function _resetTokenStoresForTests(): void {
  db.prepare(`DELETE FROM "OauthRefreshToken"`).run()
  lastExpiredSweepAt = 0
}
