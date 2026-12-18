// @vitest-environment node
// src/lib/oauth/boot-check.test.ts
// A configured key that cannot be loaded stops the server at start (R24 ruling 4.2).

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { oauthKeyProblem } from './boot-check'
import { _resetKeyPairForTests } from './keys'
import { _resetRefreshKeyForTests } from './refresh-key'

beforeEach(() => {
  vi.stubEnv('OAUTH_REFRESH_KEY', '')
  vi.stubEnv('OAUTH_REFRESH_KEY_FILE', '')
  vi.stubEnv('OAUTH_SIGNING_KEY_PRIVATE', '')
  vi.stubEnv('OAUTH_SIGNING_KEY_FILE', '')
  _resetKeyPairForTests()
  _resetRefreshKeyForTests()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('oauthKeyProblem', () => {
  it('is fine when no key is configured (random keys are used)', async () => {
    expect(await oauthKeyProblem()).toBeNull()
  })

  it('is fine for a good refresh key', async () => {
    vi.stubEnv('OAUTH_REFRESH_KEY', 'k'.repeat(48))
    expect(await oauthKeyProblem()).toBeNull()
  })

  it('names a refresh key that is too short', async () => {
    vi.stubEnv('OAUTH_REFRESH_KEY', 'short')
    expect(await oauthKeyProblem()).toMatch(/refresh key: .*at least 32/)
  })

  it('names a refresh key file that cannot be read', async () => {
    vi.stubEnv('OAUTH_REFRESH_KEY_FILE', join(tmpdir(), 'no-such-lzr24-key'))
    expect(await oauthKeyProblem()).toMatch(/^refresh key: .*ENOENT/)
  })

  it('names a signing key file that is not a PEM', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lzr24-'))
    const file = join(dir, 'bad.pem')
    writeFileSync(file, 'not a key')
    vi.stubEnv('OAUTH_SIGNING_KEY_FILE', file)
    expect(await oauthKeyProblem()).toMatch(/^signing key: /)
  })
})
