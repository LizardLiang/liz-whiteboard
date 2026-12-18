// src/lib/oauth/boot-check.ts
// A refresh key or signing key that is configured but cannot be loaded (unreadable
// file, key too short, not a PEM) is found when the server starts, not by the first
// /token request. With neither key configured, the server keeps its random
// (ephemeral) key and warns, as before.

import { getSigningKeyPair } from './keys'
import { getRefreshKey } from './refresh-key'

/**
 * Load every OAuth key that is configured. Returns the first problem as a
 * message, or null when each configured key loads.
 */
export async function oauthKeyProblem(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  try {
    if (env.OAUTH_REFRESH_KEY || env.OAUTH_REFRESH_KEY_FILE) getRefreshKey()
  } catch (error) {
    return `refresh key: ${error instanceof Error ? error.message : String(error)}`
  }
  try {
    if (env.OAUTH_SIGNING_KEY_PRIVATE || env.OAUTH_SIGNING_KEY_FILE) {
      await getSigningKeyPair()
    }
  } catch (error) {
    return `signing key: ${error instanceof Error ? error.message : String(error)}`
  }
  return null
}

/** Stop the process with a clear message when a configured key cannot be loaded. */
export async function assertOAuthKeysOrExit(
  exit: (code: number) => never = (code) => process.exit(code),
): Promise<void> {
  const problem = await oauthKeyProblem()
  if (problem === null) return
  console.error(`[oauth] cannot start: ${problem}`)
  exit(1)
}
