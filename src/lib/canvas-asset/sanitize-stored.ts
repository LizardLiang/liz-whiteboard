// src/lib/canvas-asset/sanitize-stored.ts
// One-time boot pass: re-encodes every stored asset that was saved before
// uploads were sanitized (`sanitizedAt IS NULL`). Runs in the background after
// the server is listening.
//
// Safety rules:
//   - If the decoder does not load, the pass returns without touching a row. A
//     broken install must never delete images.
//   - Rows are handled one at a time, each in its own write, so a stop partway
//     leaves the rest for the next start.
//   - A row that cannot be decoded is deleted; its element then shows the
//     broken-image placeholder. Any other error leaves the row for next boot.

import { ImageDecodeError, loadSharp, sanitizeImage } from './sanitize'
import { sniffImageMime } from './handlers'
import {
  deleteUnsanitizedAsset,
  listUnsanitizedAssetIds,
  markAssetSanitized,
  readUnsanitizedAsset,
} from '@/data/canvas-asset'

export interface SanitizeStoredResult {
  cleaned: number
  deleted: number
  failed: number
  skipped: boolean
}

export async function sanitizeStoredAssets(): Promise<SanitizeStoredResult> {
  const result: SanitizeStoredResult = {
    cleaned: 0,
    deleted: 0,
    failed: 0,
    skipped: false,
  }
  const ids = listUnsanitizedAssetIds()
  if (ids.length === 0) return result

  try {
    await loadSharp()
  } catch (error) {
    console.error(
      '[canvas-asset] image decoder unavailable; stored images were left as they are:',
      error instanceof Error ? error.message : error,
    )
    result.skipped = true
    return result
  }

  for (const id of ids) {
    const row = readUnsanitizedAsset(id)
    if (!row) continue
    try {
      const mime = sniffImageMime(row.bytes)
      if (!mime) {
        throw new ImageDecodeError('The stored bytes are not a supported image.')
      }
      const clean = await sanitizeImage(row.bytes, mime)
      markAssetSanitized(id, clean.bytes)
      result.cleaned += 1
    } catch (error) {
      if (error instanceof ImageDecodeError) {
        deleteUnsanitizedAsset(id)
        result.deleted += 1
        console.warn(
          `[canvas-asset] deleted undecodable asset ${id} (board ${row.boardId})`,
        )
      } else {
        result.failed += 1
        console.error(`[canvas-asset] could not sanitize asset ${id}:`, error)
      }
    }
  }
  console.log(
    `[canvas-asset] sanitized stored images: ${result.cleaned} cleaned, ${result.deleted} deleted, ${result.failed} failed`,
  )
  return result
}

/** Start the boot pass without awaiting it; a failure is logged, never thrown. */
export function startSanitizeStoredAssets(): void {
  sanitizeStoredAssets().catch((error) => {
    console.error('[canvas-asset] boot sanitize pass failed:', error)
  })
}
