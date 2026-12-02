import { describe, expect, it, vi } from 'vitest'
import {
  ImageUploadError,
  MAX_IMAGE_BYTES,
  errorKindForStatus,
  precheckImageFile,
  uploadCanvasAsset,
} from './upload'

describe('precheckImageFile', () => {
  it('accepts the four supported types', () => {
    for (const type of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
      expect(precheckImageFile({ type, size: 1000 })).toBeNull()
    }
  })

  it('refuses SVG and other types', () => {
    expect(precheckImageFile({ type: 'image/svg+xml', size: 10 })).toBe('type')
    expect(precheckImageFile({ type: '', size: 10 })).toBe('type')
  })

  it('refuses a file over 10 MB', () => {
    expect(
      precheckImageFile({ type: 'image/png', size: MAX_IMAGE_BYTES + 1 }),
    ).toBe('size')
    expect(
      precheckImageFile({ type: 'image/png', size: MAX_IMAGE_BYTES }),
    ).toBeNull()
  })
})

describe('errorKindForStatus', () => {
  it('names the reason for each server refusal', () => {
    expect(errorKindForStatus(413)).toBe('size')
    expect(errorKindForStatus(415)).toBe('type')
    expect(errorKindForStatus(429)).toBe('rate')
    expect(errorKindForStatus(401)).toBe('permission')
    expect(errorKindForStatus(404)).toBe('permission')
    expect(errorKindForStatus(500)).toBe('network')
  })
})

describe('uploadCanvasAsset', () => {
  it('posts boardId and file, and returns the asset id', async () => {
    const fetchImpl = vi.fn(
      async (_url: unknown, _init?: RequestInit) =>
        new Response(JSON.stringify({ assetId: 'abc' }), { status: 200 }),
    )
    const id = await uploadCanvasAsset(
      'board-1',
      new Blob(['x'], { type: 'image/png' }),
      fetchImpl,
    )
    expect(id).toBe('abc')
    const [url, init] = fetchImpl.mock.calls[0]
    expect(url).toBe('/api/canvas-assets')
    const body = init?.body as FormData
    expect(body.get('boardId')).toBe('board-1')
    expect(body.get('file')).toBeInstanceOf(Blob)
  })

  it('throws the matching kind on a refusal', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 413 }))
    await expect(
      uploadCanvasAsset(
        'b',
        new Blob(['x']),
        fetchImpl as unknown as typeof fetch,
      ),
    ).rejects.toMatchObject({ kind: 'size' })
  })

  it('throws network when the request itself fails', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('offline')
    })
    const error = await uploadCanvasAsset(
      'b',
      new Blob(['x']),
      fetchImpl as unknown as typeof fetch,
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ImageUploadError)
    expect((error as ImageUploadError).kind).toBe('network')
  })
})
