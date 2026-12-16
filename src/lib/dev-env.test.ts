// src/lib/dev-env.test.ts
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { readDevEnv } from './dev-env'
import { DEFAULT_SOCKET_IO_DEV_PORT, socketIoDevPort } from './dev-ports'

const dirs: Array<string> = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dev-env-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

describe('readDevEnv', () => {
  it('reads the file and lets the shell win', () => {
    const dir = tempDir()
    const file = join(dir, '.env.local')
    writeFileSync(file, 'A=file\nB=file\n')
    const env = readDevEnv(file, { B: 'shell' })
    expect(env.A).toBe('file')
    expect(env.B).toBe('shell')
  })

  it('expands ${VAR} the way dotenv-cli does, so both dev processes agree', () => {
    const dir = tempDir()
    const file = join(dir, '.env.local')
    writeFileSync(file, 'OTHER=4000\nSOCKET_IO_DEV_PORT=${OTHER}\n')
    expect(socketIoDevPort(readDevEnv(file, {}))).toBe(4000)
  })

  it('expands a reference to a shell variable', () => {
    const dir = tempDir()
    const file = join(dir, '.env.local')
    writeFileSync(file, 'SOCKET_IO_DEV_PORT=${FROM_SHELL}\n')
    expect(socketIoDevPort(readDevEnv(file, { FROM_SHELL: '4100' }))).toBe(4100)
  })

  it('expands a ${...} in a shell value too', () => {
    const file = join(tempDir(), '.env.local')
    writeFileSync(file, '')
    const env = readDevEnv(file, {
      OTHER: '4000',
      SOCKET_IO_DEV_PORT: '${OTHER}',
    })
    expect(socketIoDevPort(env)).toBe(4000)
  })

  it('stays silent when the file does not exist', () => {
    const warn = vi.fn()
    const env = readDevEnv(join(tempDir(), 'missing'), { X: '1' }, { warn })
    expect(env.X).toBe('1')
    expect(warn).not.toHaveBeenCalled()
  })

  it('warns and falls back to the shell when the path is a directory', () => {
    const dir = tempDir()
    const file = join(dir, '.env.local')
    mkdirSync(file)
    const warn = vi.fn()
    const env = readDevEnv(file, {}, { warn })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('EISDIR')
    expect(socketIoDevPort(env)).toBe(DEFAULT_SOCKET_IO_DEV_PORT)
  })

  it("starts the warning with the default tag, or the caller's", () => {
    const file = join(tempDir(), '.env.local')
    mkdirSync(file)
    const warn = vi.fn()
    readDevEnv(file, {}, { warn })
    readDevEnv(file, {}, { warn, tag: 'vite' })
    expect(warn.mock.calls[0][0]).toMatch(/^\[dev-env\] WARNING/)
    expect(warn.mock.calls[1][0]).toMatch(/^\[vite\] WARNING/)
  })
})
