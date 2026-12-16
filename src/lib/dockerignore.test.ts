// @vitest-environment node
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// `COPY . .` copies the build context. A deny-list `.dockerignore` once missed
// data/, so the image shipped the developer's database (password hashes and
// live sessions) and seeded an empty production volume from it. The file is an
// allow-list: nothing enters unless it is named.
const lines = readFileSync(join(process.cwd(), '.dockerignore'), 'utf8')
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'))

describe('.dockerignore', () => {
  it('starts as an allow-list that excludes everything', () => {
    expect(lines[0]).toBe('*')
  })

  it('keeps what the build and the entrypoint read by path', () => {
    // .gitignore: Tailwind skips git-ignored build output only when it exists.
    // seed.ts: entrypoint.sh runs it for SEED_ON_START=true.
    for (const path of ['!.gitignore', '!seed.ts', '!server.prod.ts']) {
      expect(lines).toContain(path)
    }
  })

  it('never re-includes local state', () => {
    const included = lines
      .filter((l) => l.startsWith('!'))
      .map((l) => l.slice(1))
    for (const path of included) {
      expect(path).not.toMatch(/^\/?data\b|\.db|\.env|attachments|\.git\b/)
    }
  })

  it('excludes databases and env files nested in an allowed directory', () => {
    for (const pattern of [
      '**/*.db',
      '**/*.db-wal',
      '**/*.db-shm',
      '**/.env',
      '**/.env.*',
    ]) {
      expect(lines).toContain(pattern)
    }
  })
})
