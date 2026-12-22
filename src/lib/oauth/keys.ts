// src/lib/oauth/keys.ts
// RS256 signing key management for the OAuth Authorization Server
//
// KEY STORAGE DECISION (first increment):
//   Load from environment variables:
//     OAUTH_SIGNING_KEY_PRIVATE  — PEM-encoded PKCS#8 RSA private key
//     OAUTH_SIGNING_KEY_KID      — Key ID string (default: "as-key-1")
//   If OAUTH_SIGNING_KEY_PRIVATE is absent, generate an ephemeral 2048-bit
//   RSA keypair at module load time. Ephemeral keys are lost on restart;
//   all issued tokens become invalid. This is acceptable for local dev/testing.
//   Production: generate a persistent keypair (e.g., via `openssl genrsa`) and
//   set OAUTH_SIGNING_KEY_PRIVATE in the server environment.
//
// How to generate a persistent keypair:
//   openssl genrsa -out oauth-private.pem 2048
//   Then set:
//     OAUTH_SIGNING_KEY_PRIVATE="$(cat oauth-private.pem)"
//     OAUTH_SIGNING_KEY_KID="as-key-1"

import { exportJWK, generateKeyPair, importJWK, importPKCS8 } from 'jose'
import type { JWK } from 'jose'
import { processShared } from '@/lib/process-shared'

export interface SigningKeyPair {
  kid: string
  privateKey: CryptoKey
  publicKey: CryptoKey
  publicJwk: JWK
}

// One pair per process: server.prod.ts loads this module twice (the built bundle
// and the socket code from source), and a token one copy signs has to verify in
// the other. The promise is held, so two first callers share one generation.
const held = processShared<{ pair: Promise<SigningKeyPair> | null }>(
  'oauthSigningKeyPair',
  () => ({ pair: null }),
)

/** The shortest RSA modulus the signing key may have (RS256 needs 2048). */
const MIN_RSA_BITS = 2048

/** Bits in the RSA modulus <n> of a JWK (base64url, big endian); 0 when it has none. */
function rsaModulusBits(n: string | undefined): number {
  const bytes = n ? Buffer.from(n, 'base64url') : Buffer.alloc(0)
  const first = bytes.findIndex((b) => b !== 0)
  if (first < 0) return 0
  return (bytes.length - first - 1) * 8 + (32 - Math.clz32(bytes[first]))
}

/**
 * Load or generate the RS256 signing keypair.
 * Called once at startup; subsequent calls return the cached pair. A failed load
 * is not kept: the next call tries again.
 */
export function getSigningKeyPair(): Promise<SigningKeyPair> {
  held.pair ??= loadSigningKeyPair().catch((error: unknown) => {
    held.pair = null
    throw error
  })
  return held.pair
}

async function loadSigningKeyPair(): Promise<SigningKeyPair> {
  const kid = process.env.OAUTH_SIGNING_KEY_KID ?? 'as-key-1'
  // Prefer an inline PEM (OAUTH_SIGNING_KEY_PRIVATE); otherwise read it from a
  // mounted file (OAUTH_SIGNING_KEY_FILE) — friendlier for Docker secrets and
  // multi-line PEMs that don't fit cleanly in an env var.
  let privatePem = process.env.OAUTH_SIGNING_KEY_PRIVATE
  if (!privatePem && process.env.OAUTH_SIGNING_KEY_FILE) {
    const { readFileSync } = await import('node:fs')
    privatePem = readFileSync(process.env.OAUTH_SIGNING_KEY_FILE, 'utf8')
    // A file that is named but holds nothing is a mistake (a failed write, a
    // truncated secret), never a request for an ephemeral key.
    if (!privatePem.trim()) {
      throw new Error(
        `[oauth/keys] OAUTH_SIGNING_KEY_FILE (${process.env.OAUTH_SIGNING_KEY_FILE}) is empty: put the PEM private key in it (openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048)`,
      )
    }
  }

  if (privatePem) {
    // Load from environment (PKCS#8 PEM).
    // extractable: true is required so the public components can be exported
    // to a JWK for the /.well-known/jwks.json endpoint.
    const privateKey = await importPKCS8(privatePem, 'RS256', {
      extractable: true,
    })

    // Derive public key from private key via JWK round-trip
    const privateJwk = await exportJWK(privateKey)
    // jose checks the modulus length only when it signs, so a short key would load,
    // pass the boot check, and fail later in the middle of a grant. Refuse it here.
    const bits = rsaModulusBits(privateJwk.n)
    if (bits < MIN_RSA_BITS) {
      throw new Error(
        `[oauth/keys] the signing key is a ${bits}-bit RSA key: use at least ${MIN_RSA_BITS} bits (openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:${MIN_RSA_BITS})`,
      )
    }
    // Strip private components to get public-only JWK
    const { d, p, q, dp, dq, qi, ...publicJwkFields } = privateJwk
    // Suppress "declared but its value is never read" for extracted private fields
    void [d, p, q, dp, dq, qi]
    const publicJwk: JWK = { ...publicJwkFields, kid, use: 'sig', alg: 'RS256' }

    const publicKey = (await importJWK(publicJwk, 'RS256')) as CryptoKey

    console.log(
      `[oauth/keys] Loaded RS256 signing key from environment (kid=${kid})`,
    )
    return { kid, privateKey, publicKey, publicJwk }
  } else {
    // Generate ephemeral keypair
    console.warn(
      '[oauth/keys] OAUTH_SIGNING_KEY_PRIVATE not set — generating EPHEMERAL RS256 keypair. ' +
        'Tokens will be invalidated on server restart. Set OAUTH_SIGNING_KEY_PRIVATE for persistence.',
    )
    const { privateKey, publicKey } = await generateKeyPair('RS256', {
      modulusLength: 2048,
    })

    const publicJwk = await exportJWK(publicKey)
    publicJwk.kid = kid
    publicJwk.use = 'sig'
    publicJwk.alg = 'RS256'

    console.log(`[oauth/keys] Generated ephemeral RS256 keypair (kid=${kid})`)
    return { kid, privateKey, publicKey, publicJwk }
  }
}

/**
 * Return the JWKS document (public key set) for the /.well-known/jwks.json endpoint.
 */
export async function getJwks(): Promise<{ keys: Array<JWK> }> {
  const pair = await getSigningKeyPair()
  return {
    keys: [pair.publicJwk],
  }
}

/** Reset cached keypair (for testing only) */
export function _resetKeyPairForTests(): void {
  held.pair = null
}
