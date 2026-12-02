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
  it('posts the file with boardId in the query, and returns the asset id', async () => {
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
    expect(url).toBe('/api/canvas-assets?boardId=board-1')
    const body = init?.body as FormData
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

  it('retries once after an in-flight 429 (Retry-After 1) and then succeeds', async () => {
    const answers = [
      new Response('{}', { status: 429, headers: { 'Retry-After': '1' } }),
      new Response(JSON.stringify({ assetId: 'abc' }), { status: 200 }),
    ]
    const fetchImpl = vi.fn(async () => answers.shift() as Response)
    const id = await uploadCanvasAsset(
      'b',
      new Blob(['x']),
      fetchImpl,
      1,
    )
    expect(id).toBe('abc')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('does not retry the per-minute 429, and fails after a second in-flight 429', async () => {
    const minute = vi.fn(
      async () =>
        new Response('{}', { status: 429, headers: { 'Retry-After': '60' } }),
    )
    await expect(
      uploadCanvasAsset('b', new Blob(['x']), minute as unknown as typeof fetch, 1),
    ).rejects.toMatchObject({ kind: 'rate' })
    expect(minute).toHaveBeenCalledTimes(1)

    const busy = vi.fn(
      async () =>
        new Response('{}', { status: 429, headers: { 'Retry-After': '1' } }),
    )
    await expect(
      uploadCanvasAsset('b', new Blob(['x']), busy as unknown as typeof fetch, 1),
    ).rejects.toMatchObject({ kind: 'rate' })
    expect(busy).toHaveBeenCalledTimes(2)
  })
})
