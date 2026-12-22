// @vitest-environment node
// src/lib/canvas-asset/sanitize-stored.test.ts
// The boot pass over assets stored before uploads were sanitized.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'

import { SanitizerUnavailableError, loadSharp } from './sanitize'
import { sanitizeStoredAssets } from './sanitize-stored'
import { db, ensureCanvasAssetSanitizedAtColumn, genId } from '@/db'
import { makeCanvasBoard, makeProject, makeUser, resetDb } from '@/test/db-helpers'

vi.mock('./sanitize', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, loadSharp: vi.fn(actual.loadSharp as () => Promise<unknown>) }
})

const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 9, 9, 9, 9])

async function png(): Promise<Buffer> {
  return sharp({
    create: { width: 6, height: 4, channels: 3, background: '#3366cc' },
  })
    .png()
    .toBuffer()
}

/** An asset row as the pre-sanitizing upload route stored it. */
function seedRaw(boardId: string, bytes: Buffer, sanitizedAt: number | null) {
  const id = genId()
  db.prepare(
    `INSERT INTO "CanvasAsset" ("id","boardId","mime","byteSize","bytes","sanitizedAt","createdAt")
     VALUES (?,?,?,?,?,?,?)`,
  ).run(id, boardId, 'image/png', bytes.length, bytes, sanitizedAt, Date.now())
  return id
}

function row(id: string) {
  return db
    .prepare('SELECT "bytes","byteSize","sanitizedAt" FROM "CanvasAsset" WHERE "id" = ?')
    .get(id) as
    | { bytes: Uint8Array; byteSize: number; sanitizedAt: number | null }
    | undefined
}

function setup() {
  const owner = makeUser()
  const project = makeProject({ ownerId: owner.id })
  return makeCanvasBoard({ projectId: project.id, name: 'A' })
}

beforeEach(() => {
  resetDb()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('sanitizeStoredAssets', () => {
  it('cleans an unsanitized row and marks it', async () => {
    const board = setup()
    const id = seedRaw(board.id, Buffer.concat([await png(), ZIP]), null)

    const result = await sanitizeStoredAssets()

    expect(result).toMatchObject({ cleaned: 1, deleted: 0, skipped: false })
    const after = row(id)!
    expect(after.sanitizedAt).not.toBeNull()
    expect(Buffer.from(after.bytes).includes(ZIP)).toBe(false)
    expect(after.byteSize).toBe(after.bytes.byteLength)
    expect((await sharp(Buffer.from(after.bytes)).metadata()).width).toBe(6)
  })

  it('deletes a row that cannot be decoded', async () => {
    const board = setup()
    const bad = seedRaw(
      board.id,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]),
      null,
    )
    const good = seedRaw(board.id, await png(), null)

    const result = await sanitizeStoredAssets()

    expect(result).toMatchObject({ cleaned: 1, deleted: 1 })
    expect(row(bad)).toBeUndefined()
    expect(row(good)!.sanitizedAt).not.toBeNull()
  })

  it('leaves already-sanitized rows alone and is a no-op the second time', async () => {
    const board = setup()
    const clean = await png()
    const done = seedRaw(board.id, clean, 1)
    seedRaw(board.id, clean, null)

    await sanitizeStoredAssets()
    const second = await sanitizeStoredAssets()

    expect(second).toMatchObject({ cleaned: 0, deleted: 0, skipped: false })
    expect(row(done)!.sanitizedAt).toBe(1)
  })

  it('touches no row when the decoder fails to load', async () => {
    const board = setup()
    const bytes = Buffer.concat([await png(), ZIP])
    const id = seedRaw(board.id, bytes, null)
    const bad = seedRaw(board.id, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]), null)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(loadSharp).mockRejectedValueOnce(
      new SanitizerUnavailableError('Could not load the "sharp" module'),
    )

    const result = await sanitizeStoredAssets()

    expect(result).toMatchObject({ skipped: true, cleaned: 0, deleted: 0 })
    expect(row(id)!.sanitizedAt).toBeNull()
    expect(Buffer.from(row(id)!.bytes).equals(bytes)).toBe(true)
    expect(row(bad)).toBeDefined()
  })
})

describe('ensureCanvasAssetSanitizedAtColumn', () => {
  it('adds the column to a CanvasAsset table that predates it, once', () => {
    const cols = () =>
      (
        db.prepare('PRAGMA table_info("CanvasAsset")').all() as Array<{
          name: string
        }>
      ).map((c) => c.name)
    db.exec('PRAGMA foreign_keys = OFF')
    db.exec('ALTER TABLE "CanvasAsset" DROP COLUMN "sanitizedAt"')
    expect(cols()).not.toContain('sanitizedAt')
    ensureCanvasAssetSanitizedAtColumn(db)
    ensureCanvasAssetSanitizedAtColumn(db)
    expect(cols().filter((c) => c === 'sanitizedAt')).toHaveLength(1)
    db.exec('PRAGMA foreign_keys = ON')
  })
})
