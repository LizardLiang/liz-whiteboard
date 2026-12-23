// src/lib/oauth/token-version.ts
// Ends tokens already signed, at a password reset and at a disconnect.
//
// Two counters, one check:
//   - User.tokenVersion, raised by a password reset, ends every token of a user.
//   - OauthAppVersion, raised when the user disconnects one app or one of its
//     logins ends early (/revoke, a reused refresh token, a replayed code), ends
//     the tokens of that user for that app (appKeyFor). The row is not the
//     consent row: it stays when the consent is deleted, and trusted apps, which
//     have no consent row, get one too.
// Every token this server signs for a user (access, collaboration, render)
// carries the values it was signed under: `token_version`, `app_key` and
// `app_version`. Every check compares them with the stored ones. A token with no
// claim is version 0, the value everything has until it is first raised, so
// tokens issued before the claims existed keep working until then.
//
// A token with no `app_key` names no app (signed before the claim existed). Any
// disconnect by its user ends it when it was issued no later than that
// disconnect. A collaboration token minted for an MCP server from before the
// claims says so (`app_unchecked`): that server keeps one token for all of a
// user's apps, so no disconnect is applied to it.
//
// The liz-whiteboard-mcp server reads the same tables for access tokens.

import { db, nowMs } from '@/db'

export const TOKEN_VERSION_CLAIM = 'token_version'
export const APP_KEY_CLAIM = 'app_key'
export const APP_VERSION_CLAIM = 'app_version'
export const APP_UNCHECKED_CLAIM = 'app_unchecked'

/** The stored version could not be read: a temporary error, not a bad token. */
export class TokenCheckUnavailableError extends Error {
  constructor(cause: unknown) {
    super('The token could not be checked right now', { cause })
    this.name = 'TokenCheckUnavailableError'
  }
}

/** The app a token was signed for, and the app's version at that time. */
export interface AppClaim {
  key: string
  version: number
}

/** What a verified token is compared by. */
export interface TokenStamp {
  tokenVersion: number
  app?: AppClaim
  /** Minted for an MCP server that names no app: no disconnect applies. */
  appUnchecked?: boolean
  /** The `iat` claim: what a token with no app claim is compared by. */
  issuedAt: number
}

function read<T>(lookup: () => T): T {
  try {
    return lookup()
  } catch (error) {
    throw new TokenCheckUnavailableError(error)
  }
}

/** The user's current token version. A user that is not stored has version 0. */
export function tokenVersionOf(userId: string): number {
  return read(() => {
    const row = db
      .prepare('SELECT "tokenVersion" FROM "User" WHERE "id" = ?')
      .get(userId) as { tokenVersion: number } | undefined
    return Number(row?.tokenVersion ?? 0)
  })
}

/** The current version of one app of a user: 0 until the first disconnect. */
export function appVersionOf(userId: string, appKey: string): number {
  return read(() => {
    const row = db
      .prepare(
        'SELECT "version" FROM "OauthAppVersion" WHERE "userId" = ? AND "appKey" = ?',
      )
      .get(userId, appKey) as { version: number } | undefined
    return Number(row?.version ?? 0)
  })
}

/** End every token signed for this user and app. */
export function endAppTokens(userId: string, appKey: string): void {
  db.prepare(
    `INSERT INTO "OauthAppVersion" ("userId", "appKey", "version", "endedAt")
     VALUES (?, ?, 1, ?)
     ON CONFLICT("userId", "appKey")
     DO UPDATE SET "version" = "version" + 1, "endedAt" = excluded."endedAt"`,
  ).run(userId, appKey, nowMs())
}

/**
 * Whether a token that names no app, issued at `issuedAt` (Unix seconds), was
 * ended by a disconnect of this user since.
 */
export function endedByDisconnectSince(
  userId: string,
  issuedAt: number,
): boolean {
  return read(() => {
    const row = db
      .prepare(
        'SELECT MAX("endedAt") AS "endedAt" FROM "OauthAppVersion" WHERE "userId" = ?',
      )
      .get(userId) as { endedAt: number | null } | undefined
    const endedAt = row?.endedAt
    return endedAt != null && issuedAt <= Math.floor(Number(endedAt) / 1000)
  })
}

/** Whether neither a reset nor a disconnect has ended a token with this stamp. */
export function isStampCurrent(userId: string, stamp: TokenStamp): boolean {
  if (stamp.tokenVersion !== tokenVersionOf(userId)) return false
  if (stamp.app) {
    return stamp.app.version === appVersionOf(userId, stamp.app.key)
  }
  return stamp.appUnchecked || !endedByDisconnectSince(userId, stamp.issuedAt)
}

/**
 * The stamp of a verified token, refused when a password reset or a disconnect
 * has ended it. `claims` is the verified payload.
 */
export function assertTokenCurrent(
  userId: string,
  claims: Record<string, unknown>,
): TokenStamp {
  const tokenVersion = claims[TOKEN_VERSION_CLAIM] ?? 0
  const appKey = claims[APP_KEY_CLAIM]
  const appVersion = claims[APP_VERSION_CLAIM] ?? 0
  const stamp: TokenStamp = {
    tokenVersion: tokenVersion as number,
    issuedAt: typeof claims.iat === 'number' ? claims.iat : 0,
    ...(claims[APP_UNCHECKED_CLAIM] === true ? { appUnchecked: true } : {}),
    ...(typeof appKey === 'string' && appKey !== ''
      ? { app: { key: appKey, version: appVersion as number } }
      : {}),
  }
  if (!isStampCurrent(userId, stamp)) {
    throw new Error('the token was ended by a password reset or a disconnect')
  }
  return stamp
}

/** The app claims of a token to be signed. */
export function appClaims(
  app: AppClaim | undefined,
  appUnchecked = false,
): Record<string, unknown> {
  if (app) {
    return { [APP_KEY_CLAIM]: app.key, [APP_VERSION_CLAIM]: app.version }
  }
  return appUnchecked ? { [APP_UNCHECKED_CLAIM]: true } : {}
}
