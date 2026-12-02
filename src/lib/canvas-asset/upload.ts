// src/lib/canvas-asset/upload.ts
// Client side of the image upload: the pre-checks, the POST, and the measure
// of a file's natural size. No server imports; safe for the browser bundle.

export const ALLOWED_IMAGE_TYPES: ReadonlyArray<string> = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]

/** Matches the server cap (`MAX_ASSET_BYTES`). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

/** The element schema refuses a picture larger than this on either side. */
export const MAX_NATURAL_SIDE = 20_000

/** Why an image could not be added. Each has its own toast. */
export type ImageUploadErrorKind =
  | 'type'
  | 'size'
  | 'dimensions'
  | 'permission'
  | 'rate'
  | 'network'
  | 'unreadable'

export class ImageUploadError extends Error {
  constructor(readonly kind: ImageUploadErrorKind) {
    super(`Image upload failed: ${kind}`)
    this.name = 'ImageUploadError'
  }
}

/** Whether the clipboard or drop item looks like an image we may upload. */
export function isAllowedImageType(type: string): boolean {
  return ALLOWED_IMAGE_TYPES.includes(type.toLowerCase())
}

/** The refusal a file earns before any byte leaves the browser, or null. */
export function precheckImageFile(file: {
  type: string
  size: number
}): ImageUploadErrorKind | null {
  if (!isAllowedImageType(file.type)) return 'type'
  if (file.size > MAX_IMAGE_BYTES) return 'size'
  return null
}

/** The refusal that matches an upload response status. */
export function errorKindForStatus(status: number): ImageUploadErrorKind {
  if (status === 413) return 'size'
  if (status === 415) return 'type'
  if (status === 429) return 'rate'
  if (status === 401 || status === 403 || status === 404) return 'permission'
  return 'network'
}

/** How long to wait before the one retry of an in-flight 429. */
export const BUSY_RETRY_DELAY_MS = 500

/** The server's in-flight 429 is the only one that asks to retry after 1 s. */
function isBusyResponse(response: Response): boolean {
  return response.status === 429 && response.headers.get('Retry-After') === '1'
}

/**
 * POST the file; resolves with the new asset's id. When the server says too
 * many uploads are running at once, waits briefly and tries once more.
 */
export async function uploadCanvasAsset(
  boardId: string,
  file: Blob,
  fetchImpl: typeof fetch = fetch,
  retryDelayMs: number = BUSY_RETRY_DELAY_MS,
): Promise<string> {
  const post = async (): Promise<Response> => {
    const body = new FormData()
    body.set('file', file)
    try {
      return await fetchImpl(
        `/api/canvas-assets?boardId=${encodeURIComponent(boardId)}`,
        {
          method: 'POST',
          body,
          credentials: 'same-origin',
        },
      )
    } catch {
      throw new ImageUploadError('network')
    }
  }
  let response = await post()
  if (isBusyResponse(response)) {
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
    response = await post()
  }
  if (!response.ok)
    throw new ImageUploadError(errorKindForStatus(response.status))
  const parsed: unknown = await response.json().catch(() => null)
  const assetId =
    parsed && typeof parsed === 'object' && 'assetId' in parsed
      ? parsed.assetId
      : null
  if (typeof assetId !== 'string') throw new ImageUploadError('network')
  return assetId
}

/** The picture's own size in pixels. Rejects with `unreadable` when it cannot decode. */
export async function measureImageFile(
  file: Blob,
): Promise<{ width: number; height: number }> {
  try {
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(file)
      const size = { width: bitmap.width, height: bitmap.height }
      bitmap.close()
      return size
    }
    return await measureWithImageElement(file)
  } catch {
    throw new ImageUploadError('unreadable')
  }
}

function measureWithImageElement(
  file: Blob,
): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const href = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(href)
      resolve({ width: image.naturalWidth, height: image.naturalHeight })
    }
    image.onerror = () => {
      URL.revokeObjectURL(href)
      reject(new Error('decode failed'))
    }
    image.src = href
  })
}
