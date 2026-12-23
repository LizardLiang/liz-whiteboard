// src/lib/oauth/token-version.ts
// Ends a user's tokens at a password reset.
//
// User.tokenVersion is a counter a password reset raises. Every token this server
// signs for a user (access, collaboration, render) carries the value it was
// signed under in the `token_version` claim, and every check compares it with
// the stored one. A token with no claim is version 0, the value every account
// has until its first reset, so tokens issued before the claim existed keep
// working until then.
//
// The liz-whiteboard-mcp server reads the same column for access tokens.

import { db } from '@/db'

export const TOKEN_VERSION_CLAIM = 'token_version'

/** The stored version could not be read: a temporary error, not a bad token. */
export class TokenCheckUnavailableError extends Error {
  constructor(cause: unknown) {
    super('The token could not be checked right now', { cause })
    this.name = 'TokenCheckUnavailableError'
  }
}

/** The user's current token version. A user that is not stored has version 0. */
export function tokenVersionOf(userId: string): number {
  try {
    const row = db
      .prepare('SELECT "tokenVersion" FROM "User" WHERE "id" = ?')
      .get(userId) as { tokenVersion: number } | undefined
    return Number(row?.tokenVersion ?? 0)
  } catch (error) {
    throw new TokenCheckUnavailableError(error)
  }
}

/**
 * The version a verified token carries, refused when a password reset has ended
 * it. `claim` is the raw `token_version` claim.
 */
export function assertTokenVersionCurrent(
  userId: string,
  claim: unknown,
): number {
  const version = claim === undefined ? 0 : claim
  if (version !== tokenVersionOf(userId)) {
    throw new Error('the token was issued before a password reset')
  }
  return version as number
}
