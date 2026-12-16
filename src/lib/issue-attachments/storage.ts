// src/lib/issue-attachments/storage.ts
// Attachment bytes on disk. Design rule (user, 2026-12-15): an uploaded file is
// inert data: no execute permission, never executed or interpreted by the
// server, never served as content the browser runs.
//
//   <dirname of DATABASE_URL file>/attachments/<sha256>
//
// - the name is the sha256 only: no extension, nothing the client chose;
// - the file is written to a temp name and renamed, with mode 0o600 (owner
//   read/write; no execute bit for anyone);
// - the directory is created with mode 0o700;
// - nothing in this module (or elsewhere) imports, requires, spawns, or
//   decompresses a blob: it is only ever read back as bytes.

import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  futimesSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** Owner read/write only. Never includes an execute bit. */
export const BLOB_FILE_MODE = 0o600
/** Owner only. */
export const BLOB_DIR_MODE = 0o700

const SHA256 = /^[0-9a-f]{64}$/

/** In-memory database mode: a private directory made once per process, never a shared name. */
let memoryDir: string | null = null
function memoryModeDir(): string {
  memoryDir ??= mkdtempSync(join(tmpdir(), 'liz-whiteboard-attachments-'))
  return memoryDir
}

/**
 * The attachments directory. `ISSUE_ATTACHMENTS_DIR` overrides it (tests, odd
 * deployments); otherwise it sits beside the database file, outside the web
 * root and `.output/public`.
 */
export function attachmentsDir(): string {
  const override = process.env.ISSUE_ATTACHMENTS_DIR
  if (override) return resolve(override)
  const url = process.env.DATABASE_URL ?? 'file:./data/app.db'
  const path = url.startsWith('file:') ? url.slice('file:'.length) : url
  if (path === ':memory:') return memoryModeDir()
  return join(dirname(resolve(path)), 'attachments')
}

/** Create the directory (mode 0o700) if it is missing. */
export function ensureAttachmentsDir(): string {
  const dir = attachmentsDir()
  mkdirSync(dir, { recursive: true, mode: BLOB_DIR_MODE })
  return dir
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Path of a blob. The sha is checked first, so it can never name another path. */
export function blobPath(sha256: string): string {
  if (!SHA256.test(sha256)) throw new Error('Invalid attachment hash')
  return join(attachmentsDir(), sha256)
}

/**
 * Store bytes under their sha256 and return the hash. Writing the same bytes
 * twice leaves one file.
 */
export function writeBlob(bytes: Uint8Array): string {
  const sha = sha256Hex(bytes)
  const dir = ensureAttachmentsDir()
  const finalPath = join(dir, sha)
  const existing = openRegularFile(finalPath)
  if (existing !== null) {
    // Refresh the age so an orphan scan running in another process leaves it
    // alone while its new row is being inserted. Done on the descriptor that
    // was just checked, so the path cannot be swapped in between.
    try {
      touchDescriptor(existing)
    } catch (error) {
      // A read-only descriptor cannot set times on every platform (Windows).
      // Retry once on a descriptor opened for writing; a blob that cannot be
      // opened that way fails with the original error.
      const writable = openRegularFile(finalPath, constants.O_RDWR)
      if (writable === null) throw error
      try {
        touchDescriptor(writable)
      } finally {
        closeSync(writable)
      }
    } finally {
      closeSync(existing)
    }
    return sha
  }
  if (lstatOrNull(finalPath) !== null) {
    throw new Error('Attachment blob is not a regular file')
  }
  const tempPath = join(dir, `.${sha}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeFileSync(tempPath, bytes, { mode: BLOB_FILE_MODE })
    // The umask can only remove bits from the mode above; this pins it.
    chmodSync(tempPath, BLOB_FILE_MODE)
    renameSync(tempPath, finalPath)
  } catch (error) {
    rmSync(tempPath, { force: true })
    throw error
  }
  return sha
}

function touchDescriptor(fd: number): void {
  const now = new Date()
  futimesSync(fd, now, now)
}

/**
 * Open a path without following a symlink and keep the handle only when it is
 * a regular file, judged by `fstat` on that handle. Returns null when the
 * path is missing, a link, or not a plain file. `access` is the
 * O_RDONLY/O_RDWR part of the open flags; reading and (on Linux) refreshing a
 * time need only O_RDONLY, so a read-only blob still opens. Where the platform
 * has no O_NOFOLLOW, an lstat check stands in.
 */
function openRegularFile(
  path: string,
  access: number = constants.O_RDONLY,
): number | null {
  // Undefined on Windows, which has no O_NOFOLLOW.
  const noFollow = (constants as Partial<typeof constants>).O_NOFOLLOW ?? 0
  if (noFollow === 0 && lstatOrNull(path)?.isFile() !== true) return null
  let fd: number
  try {
    // O_NONBLOCK: opening a FIFO planted at the name must not block the server.
    fd = openSync(
      path,
      access |
        noFollow |
        ((constants as Partial<typeof constants>).O_NONBLOCK ?? 0),
    )
  } catch {
    return null
  }
  try {
    if (fstatSync(fd).isFile()) return fd
  } catch {
    // fall through and close
  }
  closeSync(fd)
  return null
}

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

/** The stored bytes, or null when the blob is missing or is not a regular file. */
export function readBlob(sha256: string): Buffer | null {
  let fd: number | null = null
  try {
    fd = openRegularFile(blobPath(sha256))
    return fd === null ? null : readFileSync(fd)
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

export function removeBlob(sha256: string): void {
  rmSync(blobPath(sha256), { force: true })
}

/** Every blob in the directory with its age; temp files are left alone. */
export function listBlobs(): Array<{ sha256: string; modifiedMs: number }> {
  const dir = attachmentsDir()
  if (!existsSync(dir)) return []
  const out: Array<{ sha256: string; modifiedMs: number }> = []
  for (const name of readdirSync(dir)) {
    if (!SHA256.test(name)) continue
    try {
      out.push({ sha256: name, modifiedMs: statSync(join(dir, name)).mtimeMs })
    } catch {
      // Removed between readdir and stat.
    }
  }
  return out
}

/**
 * Bytes free on the volume holding the attachments, or null when the platform cannot say.
 */
export function freeDiskBytes(): number | null {
  try {
    const stats = statfsSync(ensureAttachmentsDir())
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return null
  }
}
