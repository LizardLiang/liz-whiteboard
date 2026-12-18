// src/lib/oauth/refresh-key.ts
// The secret that signs refresh tokens (see tokens.ts: a token is
// v1.<familyId>.<generation>.<HMAC-SHA256 of familyId and generation>).
//
// Stored apart from the database, the same way as the RS256 signing key (keys.ts):
//   OAUTH_REFRESH_KEY       the secret itself, at least 32 characters
//   OAUTH_REFRESH_KEY_FILE  a file holding it (Docker secret, mounted file)
// Generate one with: openssl rand -hex 32
// With neither set, a random key is made at start-up: every refresh token stops
// working when the server restarts, and each user signs in to their apps again.
//
// Rotating the key signs every client out the same way: each one gets
// invalid_grant on its next refresh and authorizes again. Back the key up with the
// signing key, not with the database file (a key that leaks together with the
// database lets its holder mint refresh tokens).

import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const MIN_REFRESH_KEY_LENGTH = 32

let _key: Buffer | null = null

function validated(secret: string, source: string): Buffer {
  const trimmed = secret.trim()
  if (trimmed.length < MIN_REFRESH_KEY_LENGTH) {
    throw new Error(
      `[oauth/refresh-key] ${source} must hold at least ${MIN_REFRESH_KEY_LENGTH} characters (generate one with: openssl rand -hex 32)`,
    )
  }
  return Buffer.from(trimmed, 'utf8')
}

/** The refresh-token signing key: loaded once, then cached. */
export function getRefreshKey(): Buffer {
  if (_key) return _key
  const inline = process.env.OAUTH_REFRESH_KEY
  const file = process.env.OAUTH_REFRESH_KEY_FILE
  if (inline) {
    _key = validated(inline, 'OAUTH_REFRESH_KEY')
  } else if (file) {
    _key = validated(readFileSync(file, 'utf8'), 'OAUTH_REFRESH_KEY_FILE')
  } else {
    console.warn(
      '[oauth/refresh-key] OAUTH_REFRESH_KEY is not set: using a random key. ' +
        'Every refresh token stops working when the server restarts. ' +
        'Set OAUTH_REFRESH_KEY or OAUTH_REFRESH_KEY_FILE (openssl rand -hex 32).',
    )
    _key = randomBytes(32)
  }
  return _key
}

/** Forget the cached key. For tests only. */
export function _resetRefreshKeyForTests(): void {
  _key = null
}
