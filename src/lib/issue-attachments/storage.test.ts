// @vitest-environment node
// src/lib/issue-attachments/storage.test.ts
// The user's rule: an uploaded file must never be executable. On POSIX the
// real file mode is checked. Windows has no execute bit to read back, so there
// the test asserts the write was asked for mode 0o600 and the blob has no
// extension.

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import * as nodeFs from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BLOB_DIR_MODE,
  BLOB_FILE_MODE,
  attachmentsDir,
  blobPath,
  ensureAttachmentsDir,
  listBlobs,
  readBlob,
  removeBlob,
  sha256Hex,
  writeBlob,
} from './storage'

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof nodeFs>()
  const mocked = {
    ...actual,
    writeFileSync: vi.fn(actual.writeFileSync),
    mkdirSync: vi.fn(actual.mkdirSync),
    lstatSync: vi.fn(actual.lstatSync),
  }
  return { ...mocked, default: mocked }
})

let root: string
const originalDir = process.env.ISSUE_ATTACHMENTS_DIR

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'issue-att-'))
  process.env.ISSUE_ATTACHMENTS_DIR = join(root, 'attachments')
  vi.mocked(nodeFs.writeFileSync).mockClear()
  vi.mocked(nodeFs.mkdirSync).mockClear()
  vi.mocked(nodeFs.lstatSync).mockClear()
})

afterEach(() => {
  if (originalDir === undefined) delete process.env.ISSUE_ATTACHMENTS_DIR
  else process.env.ISSUE_ATTACHMENTS_DIR = originalDir
  rmSync(root, { recursive: true, force: true })
})

describe('Uploaded file has no execute permission (storage)', () => {
  it('writes the blob with mode 0o600 under its bare sha256 name', () => {
    const bytes = new TextEncoder().encode('#!/bin/sh\nrm -rf /\n')
    const sha = writeBlob(bytes)

    expect(sha).toBe(sha256Hex(bytes))
    const path = blobPath(sha)
    expect(basename(path)).toBe(sha)
    expect(extname(path)).toBe('')

    const writes = vi.mocked(nodeFs.writeFileSync).mock.calls
    expect(writes).toHaveLength(1)
    expect(writes[0][2]).toMatchObject({ mode: 0o600 })
    expect(BLOB_FILE_MODE).toBe(0o600)
    expect(BLOB_FILE_MODE & 0o111).toBe(0)

    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o111).toBe(0)
      expect(statSync(path).mode & 0o077).toBe(0)
    }
    expect(readBlob(sha)?.equals(Buffer.from(bytes))).toBe(true)
  })

  it('creates the directory with mode 0o700, outside the web root', () => {
    ensureAttachmentsDir()
    const calls = vi.mocked(nodeFs.mkdirSync).mock.calls
    expect(calls[0][1]).toMatchObject({ recursive: true, mode: 0o700 })
    expect(BLOB_DIR_MODE).toBe(0o700)
    expect(attachmentsDir()).toBe(join(root, 'attachments'))
    if (process.platform !== 'win32') {
      expect(statSync(attachmentsDir()).mode & 0o077).toBe(0)
    }
  })

  it('derives the directory from the database file, beside it', () => {
    delete process.env.ISSUE_ATTACHMENTS_DIR
    const prior = process.env.DATABASE_URL
    process.env.DATABASE_URL = `file:${join(root, 'data', 'app.db')}`
    try {
      expect(attachmentsDir()).toBe(join(root, 'data', 'attachments'))
    } finally {
      process.env.DATABASE_URL = prior
    }
  })

  // Windows marks a 0o400 file read-only for every handle, so no handle can refresh it.
  it.skipIf(process.platform === 'win32')(
    'accepts a duplicate upload when the stored blob is read-only (S-R3-9)',
    () => {
      const bytes = new Uint8Array([1, 2, 3, 4])
      const sha = writeBlob(bytes)
      chmodSync(blobPath(sha), 0o400)
      expect(writeBlob(bytes)).toBe(sha)
      expect(readBlob(sha)?.length).toBe(4)
    },
  )

  it('stores identical bytes once and leaves no temp file behind', () => {
    const bytes = new Uint8Array([1, 2, 3])
    expect(writeBlob(bytes)).toBe(writeBlob(bytes))
    expect(listBlobs()).toHaveLength(1)
    expect(vi.mocked(nodeFs.writeFileSync).mock.calls).toHaveLength(1)
  })

  it('refuses a hash that is not 64 hex characters, so no path can be built', () => {
    expect(() => blobPath('../../etc/passwd')).toThrow()
    expect(() => blobPath('abc')).toThrow()
    expect(readBlob('../x')).toBeNull()
  })

  it('removes a blob and ignores stray non-blob files when listing', () => {
    const sha = writeBlob(new Uint8Array([9]))
    writeFileSync(join(attachmentsDir(), 'notes.txt'), 'x')
    expect(listBlobs().map((b) => b.sha256)).toEqual([sha])
    removeBlob(sha)
    expect(listBlobs()).toHaveLength(0)
  })

  it('uses a private per-process directory in :memory: mode, never a shared /tmp name', () => {
    delete process.env.ISSUE_ATTACHMENTS_DIR
    const prior = process.env.DATABASE_URL
    process.env.DATABASE_URL = ':memory:'
    try {
      const dir = attachmentsDir()
      expect(dir).not.toBe(join(tmpdir(), 'liz-whiteboard-attachments'))
      expect(
        dir.startsWith(join(tmpdir(), 'liz-whiteboard-attachments-')),
      ).toBe(true)
      expect(attachmentsDir()).toBe(dir)
      rmSync(dir, { recursive: true, force: true })
    } finally {
      process.env.DATABASE_URL = prior
    }
  })

  it('refuses to serve anything that is not a regular file', () => {
    const sha = sha256Hex(new Uint8Array([4, 2]))
    ensureAttachmentsDir()
    mkdirSync(blobPath(sha))
    expect(readBlob(sha)).toBeNull()
    expect(() => writeBlob(new Uint8Array([4, 2]))).toThrow(/regular file/)
  })

  it('refuses a symlink planted at a blob name', () => {
    const secret = join(root, 'secret.txt')
    writeFileSync(secret, 'secret')
    const sha = sha256Hex(new Uint8Array([7, 7]))
    ensureAttachmentsDir()
    try {
      symlinkSync(secret, blobPath(sha))
    } catch {
      return // Windows without the symlink privilege: the directory case above covers lstat.
    }
    expect(readBlob(sha)).toBeNull()
  })

  // S-3: the file is opened without following links and judged by fstat on
  // that handle. A path check that passes and a link swapped in afterwards
  // (simulated here by a stat that lies) must not leak the link's target.
  it('does not follow a symlink swapped in after a path check passed', () => {
    if (process.platform === 'win32') return // no O_NOFOLLOW there
    const secret = join(root, 'secret.txt')
    writeFileSync(secret, 'secret')
    const sha = sha256Hex(new Uint8Array([8, 8]))
    ensureAttachmentsDir()
    try {
      symlinkSync(secret, blobPath(sha))
    } catch {
      return // no symlink privilege on this host
    }
    const actual = nodeFs.lstatSync(secret)
    vi.mocked(nodeFs.lstatSync).mockReturnValue(actual)
    expect(readBlob(sha)).toBeNull()
  })

  it('does not refresh the age of a symlink target when the name is a link', () => {
    const secret = join(root, 'secret.txt')
    writeFileSync(secret, 'secret')
    const old = new Date(2020, 0, 1)
    nodeFs.utimesSync(secret, old, old)
    const sha = sha256Hex(new Uint8Array([9, 9]))
    ensureAttachmentsDir()
    try {
      symlinkSync(secret, blobPath(sha))
    } catch {
      return
    }
    expect(() => writeBlob(new Uint8Array([9, 9]))).toThrow(/regular file/)
    expect(statSync(secret).mtimeMs).toBe(old.getTime())
  })
})
