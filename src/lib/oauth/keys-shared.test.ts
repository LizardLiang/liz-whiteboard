// @vitest-environment node
// src/lib/oauth/keys-shared.test.ts
// server.prod.ts loads keys.ts twice (the built bundle and the socket code from
// source). Without a configured key both copies must still hold one key pair.

import { describe, expect, it, vi } from 'vitest'

describe('the generated signing key belongs to the process', () => {
  it('two copies of the module, asked at once, get one key pair', async () => {
    vi.stubEnv('OAUTH_SIGNING_KEY_PRIVATE', '')
    vi.stubEnv('OAUTH_SIGNING_KEY_FILE', '')
    const bundle = await import('./keys')
    vi.resetModules()
    const sockets = await import('./keys')
    expect(sockets).not.toBe(bundle)
    bundle._resetKeyPairForTests()

    const [a, b] = await Promise.all([
      bundle.getSigningKeyPair(),
      sockets.getSigningKeyPair(),
    ])

    expect(b.publicJwk.n).toBe(a.publicJwk.n)
  })
})
