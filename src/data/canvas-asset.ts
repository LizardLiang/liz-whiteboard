// src/data/canvas-asset.ts
// Data access layer for the CanvasAsset entity: the bytes behind a canvas
// "image" element. Same style as src/data/canvas-element.ts (raw
// db.prepare, parameterised, insert/genId/nowMs from @/db).
//
// Two read functions on purpose. `findCanvasAssetMeta` never selects the
// BLOB, so an access check or an ownership check does not pull up to 10 MB
// into memory; only `readCanvasAssetBytes` does.

import { db, genId, insert, nowMs } from '@/db'

export interface CanvasAssetMeta {
  id: string
  boardId: string
  mime: string
  byteSize: number
  createdByUserId: string | null
  createdAt: Date
}

export interface CanvasAssetBytes {
  mime: string
  bytes: Uint8Array<ArrayBuffer>
}

function mapMeta(
  row: Record<string, unknown> | undefined,
): CanvasAssetMeta | null {
  if (!row) return null
  return {
    id: row.id as string,
    boardId: row.boardId as string,
    mime: row.mime as string,
    byteSize: Number(row.byteSize),
    createdByUserId: (row.createdByUserId as string | null) ?? null,
    createdAt: new Date(Number(row.createdAt)),
  }
}

/** Store one uploaded file for a board and return its metadata. */
export function insertCanvasAsset(data: {
  boardId: string
  mime: string
  bytes: Uint8Array
  createdByUserId: string | null
}): CanvasAssetMeta {
  const id = genId()
  insert('CanvasAsset', {
    id,
    boardId: data.boardId,
    mime: data.mime,
    byteSize: data.bytes.byteLength,
    bytes: data.bytes,
    createdByUserId: data.createdByUserId,
    createdAt: nowMs(),
  })
  return findCanvasAssetMeta(id)!
}

/** One asset's metadata (no bytes), or null when it does not exist. */
export function findCanvasAssetMeta(id: string): CanvasAssetMeta | null {
  return mapMeta(
    db
      .prepare(
        'SELECT "id","boardId","mime","byteSize","createdByUserId","createdAt" FROM "CanvasAsset" WHERE "id" = ?',
      )
      .get(id),
  )
}

/** One asset's mime type and bytes, or null when it does not exist. */
export function readCanvasAssetBytes(id: string): CanvasAssetBytes | null {
  const row = db
    .prepare('SELECT "mime","bytes" FROM "CanvasAsset" WHERE "id" = ?')
    .get(id)
  if (!row) return null
  return { mime: row.mime as string, bytes: toUint8Array(row.bytes) }
}

function toUint8Array(value: unknown): Uint8Array<ArrayBuffer> {
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (value instanceof Uint8Array) {
    return value.buffer instanceof ArrayBuffer
      ? (value as Uint8Array<ArrayBuffer>)
      : new Uint8Array(value)
  }
  throw new Error('CanvasAsset bytes column did not return binary data')
}
