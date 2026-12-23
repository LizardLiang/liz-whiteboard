// @vitest-environment node
// Opening a database file from before the token versions, through src/db.ts as
// the server does at boot, adds what the token checks read.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'

const dir = mkdtempSync(join(tmpdir(), 'liz-upgrade-'))
const url = `file:${join(dir, 'old.db').replaceAll('\\', '/')}`

async function boot() {
  vi.resetModules()
  vi.stubEnv('DATABASE_URL', url)
  return (await import('@/db')).db
}

afterAll(() => {
  vi.unstubAllEnvs()
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Windows keeps the open database file until the worker exits.
  }
})

describe('booting on a database from before the token versions', () => {
  it('adds the user version column and the app version table', async () => {
    const before = await boot()
    before.exec('ALTER TABLE "User" DROP COLUMN "tokenVersion"')
    before.exec('DROP TABLE "OauthAppVersion"')
    before
      .prepare(
        'INSERT INTO "User" ("id","username","email","passwordHash","createdAt","updatedAt") VALUES (?,?,?,?,?,?)',
      )
      .run('u1', 'u1', 'u1@example.com', 'hash', 1, 1)
    const after = await boot()

    expect(
      after.prepare('SELECT "tokenVersion" FROM "User" WHERE "id" = ?').get('u1'),
    ).toEqual({ tokenVersion: 0 })
    expect(
      after.prepare('SELECT COUNT(*) AS n FROM "OauthAppVersion"').get(),
    ).toEqual({ n: 0 })
    // And again, as every later boot does.
    await expect(boot()).resolves.toBeDefined()
  })
})
