// src/lib/oauth/codes.ts
// In-memory authorization code store
//
// STORAGE DECISION (first increment):
//   Auth codes are stored in a module-level Map with TTL-based expiry.
//   Each code is single-use and short-lived (default 120 seconds).
//   Tradeoffs:
//   - PRO: No schema change required for this increment
//   - CON: Lost on server restart; not suitable for multi-instance deployments
//   - Follow-up slice: persist codes in an oauth_codes DB table
//
// The cleanup is lazy (on lookup) plus a periodic sweep.

import { randomBytes } from 'node:crypto'
import { appKeyFor } from './app-key'
import type { OAuthConfig } from './config'

export interface AuthCode {
  code: string
  clientId: string
  redirectUri: string
  userId: string
  codeChallenge: string
  codeChallengeMethod: 'S256'
  resource: string
  scope: string
  expiresAt: number // unix ms
  used: boolean
  /** Refresh-token family the code produced; set once tokens are issued. */
  familyId?: string
  /**
   * Set on a used code whose login must not survive: the code was replayed, or
   * its user's access was revoked. The family may not be persisted yet.
   */
  voided?: boolean
}

// In-memory store: code → AuthCode
const codeStore = new Map<string, AuthCode>()

/** Periodically sweep expired/used codes every 5 minutes */
const SWEEP_INTERVAL_MS = 5 * 60 * 1000
let sweepTimer: ReturnType<typeof setInterval> | null = null

function startSweep(): void {
  if (sweepTimer) return
  sweepTimer = setInterval(() => {
    const now = Date.now()
    for (const [code, entry] of codeStore) {
      // Used codes stay until expiry so a replay can still find its family.
      if (entry.expiresAt < now) {
        codeStore.delete(code)
      }
    }
  }, SWEEP_INTERVAL_MS)
  // Don't keep Node.js alive just for cleanup
  sweepTimer.unref()
}

/**
 * Issue a new authorization code bound to the given parameters.
 * Returns the raw code string.
 */
export function issueAuthCode(
  params: Omit<AuthCode, 'code' | 'expiresAt' | 'used'>,
  config: Pick<OAuthConfig, 'authCodeTtl'>,
): string {
  startSweep()
  const code = randomBytes(32).toString('base64url')
  const expiresAt = Date.now() + config.authCodeTtl * 1000
  codeStore.set(code, { ...params, code, expiresAt, used: false })
  return code
}

/**
 * Look up an authorization code without consuming it: the code when it is valid
 * and unused, null otherwise. /token checks a request against it first and
 * consumes it only once the request passes every check, so a request refused for
 * another reason leaves the code usable.
 */
export function peekAuthCode(code: string): AuthCode | null {
  const entry = codeStore.get(code)
  if (!entry || entry.used || entry.expiresAt < Date.now()) return null
  return entry
}

/**
 * Look up and consume an authorization code.
 * Returns the AuthCode if valid and unused; null if invalid/expired/already used.
 * The code is marked used on successful retrieval (single-use guarantee).
 */
export function consumeAuthCode(code: string): AuthCode | null {
  const entry = codeStore.get(code)
  if (!entry) return null
  if (entry.used) return null
  if (entry.expiresAt < Date.now()) {
    codeStore.delete(code)
    return null
  }
  // Mark as used (prevent replay)
  entry.used = true
  return entry
}

/** Record the refresh-token family that a consumed code produced. */
export function setAuthCodeFamily(code: string, familyId: string): void {
  const entry = codeStore.get(code)
  if (entry?.used) entry.familyId = familyId
}

/**
 * Record a replay of an already-used code (RFC 6749 §4.1.2) and return the
 * refresh-token family its first use produced, or null when none is recorded
 * yet. The replay is flagged even when the family is not persisted yet, so the
 * first use can see it after token issuance (isCodeVoided). Returns null
 * for unknown, unused or expired codes.
 */
export function recordCodeReplay(code: string): string | null {
  const entry = codeStore.get(code)
  if (!entry || !entry.used || entry.expiresAt < Date.now()) return null
  entry.voided = true
  return entry.familyId ?? null
}

/** True when the login this consumed code produced must not survive. */
export function isCodeVoided(code: string): boolean {
  return codeStore.get(code)?.voided === true
}

/**
 * End the codes of a user, of one app (`appKeyFor`) or of every app: an unused
 * code is dropped, and a used one is voided so that an exchange still issuing
 * its tokens keeps none. Called by password reset and by revoking an app.
 * Returns how many codes it ended: expired and already voided ones do not count.
 */
export function revokeCodesFor(userId: string, appKey?: string): number {
  let ended = 0
  for (const [code, entry] of codeStore) {
    if (entry.userId !== userId) continue
    if (appKey !== undefined && appKeyFor(entry.clientId) !== appKey) continue
    if (entry.expiresAt >= Date.now() && !entry.voided) ended += 1
    if (entry.used) entry.voided = true
    else codeStore.delete(code)
  }
  return ended
}

/** Reset the store (for testing only) */
export function _resetCodesForTests(): void {
  codeStore.clear()
}
