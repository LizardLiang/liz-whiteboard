// @vitest-environment node
// src/data/canvas-asset.test.ts
// Data-layer tests for CanvasAsset against the in-memory SQLite database.

import { beforeEach, describe, expect, it } from 'vitest'

import {
  findCanvasAssetMeta,
  insertCanvasAsset,
  readCanvasAssetBytes,
} from './canvas-asset'
import { createCanvasElement, updateCanvasElement } from './canvas-element'
import { deleteCanvasBoard } from './canvas-board'
import { db, genId } from '@/db'
import {
  makeCanvasBoard,
  makeProject,
  makeUser,
  resetDb,
} from '@/test/db-helpers'

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 0, 255,
])

function board() {
  return makeCanvasBoard({ projectId: makeProject().id })
}

function imageElement(boardId: string, assetId: string) {
  return {
    boardId,
    kind: 'image' as const,
    positionX: 0,
    positionY: 0,
    width: 300,
    height: 200,
    props: {
      kind: 'image' as const,
      assetId,
      naturalWidth: 1200,
      naturalHeight: 800,
    },
  }
}

beforeEach(() => resetDb())

describe('canvas asset data layer', () => {
  it('round-trips the exact bytes of a BLOB', () => {
    const b = board()
    const meta = insertCanvasAsset({
      boardId: b.id,
      mime: 'image/png',
      bytes: PNG,
      createdByUserId: null,
    })
    expect(meta.byteSize).toBe(PNG.byteLength)
    const read = readCanvasAssetBytes(meta.id)!
    expect(read.mime).toBe('image/png')
    expect(Array.from(read.bytes)).toEqual(Array.from(PNG))
  })

  it('returns metadata without the bytes, and null for an unknown id', () => {
    const b = board()
    const meta = insertCanvasAsset({
      boardId: b.id,
      mime: 'image/png',
      bytes: PNG,
      createdByUserId: null,
    })
    const found = findCanvasAssetMeta(meta.id)!
    expect(found.boardId).toBe(b.id)
    expect('bytes' in found).toBe(false)
    expect(findCanvasAssetMeta(genId())).toBeNull()
    expect(readCanvasAssetBytes(genId())).toBeNull()
  })

  it('records the uploader and keeps the asset when the user is deleted', () => {
    const user = makeUser()
    const b = board()
    const meta = insertCanvasAsset({
      boardId: b.id,
      mime: 'image/png',
      bytes: PNG,
      createdByUserId: user.id,
    })
    expect(findCanvasAssetMeta(meta.id)!.createdByUserId).toBe(user.id)
    db.prepare('DELETE FROM "User" WHERE "id" = ?').run(user.id)
    expect(findCanvasAssetMeta(meta.id)!.createdByUserId).toBeNull()
  })

  it('deletes assets with their board', async () => {
    const b = board()
    const a1 = insertCanvasAsset({
      boardId: b.id,
      mime: 'image/png',
      bytes: PNG,
      createdByUserId: null,
    })
    const a2 = insertCanvasAsset({
      boardId: b.id,
      mime: 'image/png',
      bytes: PNG,
      createdByUserId: null,
    })
    await deleteCanvasBoard(b.id)
    expect(findCanvasAssetMeta(a1.id)).toBeNull()
    expect(findCanvasAssetMeta(a2.id)).toBeNull()
  })
})

describe('image element asset ownership', () => {
  it('creates an image element for an asset of the same board', async () => {
    const b = board()
    const asset = insertCanvasAsset({
      boardId: b.id,
      mime: 'image/png',
      bytes: PNG,
      createdByUserId: null,
    })
    const el = await createCanvasElement(imageElement(b.id, asset.id))
    expect(el.kind).toBe('image')
  })

  it('refuses an asset that belongs to another board', async () => {
    const mine = board()
    const other = board()
    const foreign = insertCanvasAsset({
      boardId: other.id,
      mime: 'image/png',
      bytes: PNG,
      createdByUserId: null,
    })
    await expect(
      createCanvasElement(imageElement(mine.id, foreign.id)),
    ).rejects.toThrow('Image asset not found on this board')
  })

  it('refuses an asset id that does not exist, with the same message', async () => {
    const mine = board()
    await expect(
      createCanvasElement(imageElement(mine.id, genId())),
    ).rejects.toThrow('Image asset not found on this board')
  })

  it('refuses re-pointing an existing image element at another board asset', async () => {
    const mine = board()
    const other = board()
    const own = insertCanvasAsset({
      boardId: mine.id,
      mime: 'image/png',
      bytes: PNG,
      createdByUserId: null,
    })
    const foreign = insertCanvasAsset({
      boardId: other.id,
      mime: 'image/png',
      bytes: PNG,
      createdByUserId: null,
    })
    const el = await createCanvasElement(imageElement(mine.id, own.id))
    await expect(
      updateCanvasElement(el.id, {
        props: {
          kind: 'image',
          assetId: foreign.id,
          naturalWidth: 10,
          naturalHeight: 10,
        },
      }),
    ).rejects.toThrow('Image asset not found on this board')
  })

  it('rejects malformed image props', async () => {
    const b = board()
    await expect(
      createCanvasElement({
        ...imageElement(b.id, 'not-a-uuid'),
      }),
    ).rejects.toThrow()
    await expect(
      createCanvasElement({
        ...imageElement(b.id, genId()),
        props: {
          kind: 'image',
          assetId: genId(),
          naturalWidth: 0,
          naturalHeight: 5,
        },
      } as never),
    ).rejects.toThrow()
  })
})
