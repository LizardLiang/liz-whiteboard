// src/lib/oauth/collab-verify.ts
// Validates collab-audience JWTs issued by /api/collab-token.
//
// Since the collab server runs in the same process as the AS, we can verify
// the JWT directly using the AS signing key (via getSigningKeyPair()) rather
// than making an HTTP round-trip to the JWKS endpoint.
//
// Validated claims: RS256 algorithm, correct signature, iss == AS issuer,
// token_use == 'collab', aud contains collabResourceUri, nbf and exp within
// the clock leeway of jwt-leeway.ts, and token_version still the user's (see
// token-version.ts).

import { getOAuthConfig } from './config'
import { getSigningKeyPair } from './keys'
import { jwtVerifyWithLeeway } from './jwt-leeway'
import { TOKEN_VERSION_CLAIM, assertTokenVersionCurrent } from './token-version'

/**
 * Claim marking a token as minted by /api/collab-token. OAuth-flow access
 * tokens never carry it, so they cannot pass as collab tokens even if their
 * audience were to match.
 */
export const COLLAB_TOKEN_USE = 'collab'

export interface CollabTokenPayload {
  /** User.id of the acting user */
  sub: string
  /** JWT expiration (Unix seconds) */
  exp: number
  /** The user's token version the token was signed under. */
  tokenVersion: number
}

/**
 * Validate a collab-audience JWT.
 * Throws on any validation failure (invalid signature, wrong aud, expired, etc.).
 * Returns the verified payload on success.
 */
export async function validateCollabToken(
  token: string,
): Promise<CollabTokenPayload> {
  const { issuer, collabResourceUri } = getOAuthConfig()

  const { publicKey } = await getSigningKeyPair()

  const { payload } = await jwtVerifyWithLeeway(token, publicKey, {
    issuer,
    audience: collabResourceUri,
    algorithms: ['RS256'],
  })

  if (payload.token_use !== COLLAB_TOKEN_USE) {
    throw new Error('collab JWT missing token_use=collab claim')
  }

  const sub = payload.sub
  if (!sub || typeof sub !== 'string') {
    throw new Error('collab JWT missing or invalid sub claim')
  }

  const exp = payload.exp
  if (exp === undefined || typeof exp !== 'number') {
    throw new Error('collab JWT missing exp claim')
  }

  // Last, so nothing is awaited between this read and the caller's next step.
  const tokenVersion = assertTokenVersionCurrent(
    sub,
    payload[TOKEN_VERSION_CLAIM],
  )

  return { sub, exp, tokenVersion }
}
