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

  // R25-3: a key file that is named but holds nothing must stop the boot, not
  // fall back to a random key that dies at every restart.
  it.each(['', '\n', '  \r\n\t '])(
    'refuses a signing key file with empty content (%j)',
    async (content) => {
      const dir = mkdtempSync(join(tmpdir(), 'lzr25-'))
      const file = join(dir, 'empty.pem')
      writeFileSync(file, content)
      vi.stubEnv('OAUTH_SIGNING_KEY_FILE', file)
      expect(await oauthKeyProblem()).toMatch(
        /^signing key: .*OAUTH_SIGNING_KEY_FILE .*is empty/,
      )
    },
  )

  it.each(['', '\n', '   \n'])(
    'refuses a refresh key file with empty content (%j)',
    async (content) => {
      const dir = mkdtempSync(join(tmpdir(), 'lzr25-'))
      const file = join(dir, 'empty.key')
      writeFileSync(file, content)
      vi.stubEnv('OAUTH_REFRESH_KEY_FILE', file)
      expect(await oauthKeyProblem()).toMatch(
        /^refresh key: .*OAUTH_REFRESH_KEY_FILE.*at least 32/,
      )
    },
  )

  // R27-P1: a key shorter than 2048 bits loads, but jose refuses to sign with it,
  // so the boot check must name it.
  it.each([1024, 1536, 2047])('refuses a %i-bit signing key', async (bits) => {
    const { generateKeyPairSync } = await import('node:crypto')
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: bits })
    const dir = mkdtempSync(join(tmpdir(), 'lzr27-'))
    const file = join(dir, 'short.pem')
    writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }))
    vi.stubEnv('OAUTH_SIGNING_KEY_FILE', file)
    expect(await oauthKeyProblem()).toMatch(
      new RegExp('^signing key: .*' + bits + '-bit RSA key: use at least 2048'),
    )
  })

  it('accepts a signing key file that holds a PEM', async () => {
    const { generateKeyPairSync } = await import('node:crypto')
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const dir = mkdtempSync(join(tmpdir(), 'lzr25-'))
    const file = join(dir, 'ok.pem')
    writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }))
    vi.stubEnv('OAUTH_SIGNING_KEY_FILE', file)
    expect(await oauthKeyProblem()).toBeNull()
  })

  // R6-1: a short shared secret can be guessed at the speed the server answers.
  it.each(['x', 'secret', '<shared-with-the-app>', 'k'.repeat(31)])(
    'refuses the shared secret %j',
    async (secret) => {
      vi.stubEnv('MCP_CLIENT_SECRET', secret)
      expect(await oauthKeyProblem()).toBe(
        'MCP_CLIENT_SECRET is shorter than 32 characters. Make one with "openssl rand -hex 32" and set the same value on this app and on the MCP server.',
      )
    },
  )

  it.each(['', 'k'.repeat(32), 'k'.repeat(48)])(
    'accepts the shared secret %j',
    async (secret) => {
      vi.stubEnv('MCP_CLIENT_SECRET', secret)
      expect(await oauthKeyProblem()).toBeNull()
    },
  )

  it('counts characters, not UTF-16 units', async () => {
    vi.stubEnv('MCP_CLIENT_SECRET', '\u{1F511}'.repeat(16))
    expect(await oauthKeyProblem()).toMatch(/^MCP_CLIENT_SECRET is shorter/)
  })
})
