import { describe, expect, it } from 'vitest'
import { MAX_CONCURRENT_UPLOADS, runPool } from './pool'
import { uploadCanvasAsset } from './upload'

describe('runPool', () => {
  it('never runs more than the limit at once and keeps result order', async () => {
    let running = 0
    let peak = 0
    const results = await runPool([5, 1, 4, 2, 3, 0, 6], 3, async (n) => {
      running += 1
      peak = Math.max(peak, running)
      await new Promise((r) => setTimeout(r, n))
      running -= 1
      return n * 10
    })
    expect(results).toEqual([50, 10, 40, 20, 30, 0, 60])
    expect(peak).toBe(3)
  })

  it('answers an empty list', async () => {
    expect(await runPool([], 3, async (n: number) => n)).toEqual([])
  })

  it('uploads 6 files against a server that 429s a 4th concurrent request', async () => {
    let running = 0
    let refused = 0
    const fetchImpl = (async () => {
      if (running >= 3) {
        refused += 1
        return new Response('{}', { status: 429, headers: { 'Retry-After': '1' } })
      }
      running += 1
      await new Promise((r) => setTimeout(r, 5))
      running -= 1
      return new Response(JSON.stringify({ assetId: `a${Math.random()}` }), {
        status: 200,
      })
    }) as unknown as typeof fetch
    const files = Array.from({ length: 6 }, () => new Blob(['x']))
    const ids = await runPool(files, MAX_CONCURRENT_UPLOADS, (file) =>
      uploadCanvasAsset('b', file, fetchImpl, 1),
    )
    expect(ids).toHaveLength(6)
    expect(refused).toBe(0)
  })
})
