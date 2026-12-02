import { describe, expect, it, vi } from 'vitest'
import {
  FAILED_RETRY_MS,
  LOAD_TIMEOUT_MS,
  createImageCache,
} from './image-cache'

function fakeImages() {
  const made: Array<{
    src: string
    decoding: string
    onload: (() => void) | null
    onerror: (() => void) | null
    decode?: () => Promise<void>
  }> = []
  const makeImage = () => {
    const image = {
      src: '',
      decoding: '',
      onload: null as (() => void) | null,
      onerror: null as (() => void) | null,
    }
    made.push(image)
    return image
  }
  return { made, makeImage }
}

describe('image cache load timeout', () => {
  it('frees the waiters of a load that never answers after 8 s, without a redraw', async () => {
    vi.useFakeTimers()
    try {
      const { makeImage } = fakeImages()
      const cache = createImageCache(makeImage)
      const listener = vi.fn()
      cache.subscribe(listener)
      const loaded = cache.load('/never')
      const idle = cache.settled()
      expect(LOAD_TIMEOUT_MS).toBe(8000)
      await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS - 1)
      expect(cache.get('/never').state).toBe('loading')
      await vi.advanceTimersByTimeAsync(1)
      expect((await loaded).state).toBe('loading')
      await idle
      expect(cache.pending()).toBe(0)
      expect(listener).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not time out a load that finished in time, and ignores a late answer from an abandoned element', async () => {
    vi.useFakeTimers()
    try {
      let t = 0
      const { made, makeImage } = fakeImages()
      const cache = createImageCache(makeImage, () => t)
      cache.get('/ok')
      made[0].onload?.()
      await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS * 2)
      expect(cache.get('/ok').state).toBe('ready')

      cache.get('/slow')
      made[1].onerror?.()
      expect(cache.get('/slow').state).toBe('failed')
      t += FAILED_RETRY_MS
      expect(cache.get('/slow').state).toBe('loading')
      // The first, abandoned element answering now must not settle the retry.
      made[1].onload?.()
      expect(cache.get('/slow').state).toBe('loading')
      made[2].onload?.()
      expect(cache.get('/slow').state).toBe('ready')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('image cache', () => {
  it('starts one load per URL and answers loading until it settles', () => {
    const { made, makeImage } = fakeImages()
    const cache = createImageCache(makeImage)
    expect(cache.get('/a').state).toBe('loading')
    expect(cache.get('/a').state).toBe('loading')
    expect(made).toHaveLength(1)
    expect(made[0].src).toBe('/a')
    expect(made[0].decoding).toBe('async')
    expect(cache.pending()).toBe(1)
  })

  it('turns ready on load and tells the subscribers', () => {
    const { made, makeImage } = fakeImages()
    const cache = createImageCache(makeImage)
    const listener = vi.fn()
    cache.subscribe(listener)
    cache.get('/a')
    made[0].onload?.()
    expect(cache.get('/a').state).toBe('ready')
    expect(cache.get('/a').image).toBe(made[0])
    expect(listener).toHaveBeenCalledTimes(1)
    expect(cache.pending()).toBe(0)
  })

  it('waits for decode when the image has one', async () => {
    const { made, makeImage } = fakeImages()
    const cache = createImageCache(makeImage)
    cache.get('/a')
    made[0].decode = () => Promise.resolve()
    made[0].onload?.()
    expect(cache.get('/a').state).toBe('loading')
    await cache.settled()
    expect(cache.get('/a').state).toBe('ready')
  })

  it('marks a broken file failed, and settles waiters', async () => {
    const { made, makeImage } = fakeImages()
    const cache = createImageCache(makeImage)
    const loaded = cache.load('/bad')
    made[0].onerror?.()
    expect((await loaded).state).toBe('failed')
    expect(cache.pending()).toBe(0)
  })

  it('retries a failed URL only after the retry delay', () => {
    const { made, makeImage } = fakeImages()
    let clock = 0
    const cache = createImageCache(makeImage, () => clock)
    cache.get('/a')
    made[0].onerror?.()
    clock = FAILED_RETRY_MS - 1
    expect(cache.get('/a').state).toBe('failed')
    expect(made).toHaveLength(1)
    clock = FAILED_RETRY_MS
    expect(cache.get('/a').state).toBe('loading')
    expect(made).toHaveLength(2)
  })

  it('settled() resolves at once when nothing is loading', async () => {
    const cache = createImageCache(fakeImages().makeImage)
    await expect(cache.settled()).resolves.toBeUndefined()
  })
})

describe('image cache late answers', () => {
  it('frees waiters at 8 s but lets the load finish: ready at 12 s and a redraw fires', async () => {
    vi.useFakeTimers()
    try {
      const { made, makeImage } = fakeImages()
      const cache = createImageCache(makeImage)
      const listener = vi.fn()
      cache.subscribe(listener)
      const loaded = cache.load('/slow')
      const idle = cache.settled()
      await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS)
      await loaded
      await idle
      expect(cache.pending()).toBe(0)
      expect(listener).not.toHaveBeenCalled()
      expect(cache.get('/slow').state).toBe('loading')
      await vi.advanceTimersByTimeAsync(4000)
      made[0].onload?.()
      expect(cache.get('/slow').state).toBe('ready')
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a late error after the deadline marks the slot failed and redraws', async () => {
    vi.useFakeTimers()
    try {
      const { made, makeImage } = fakeImages()
      const cache = createImageCache(makeImage)
      const listener = vi.fn()
      cache.subscribe(listener)
      cache.get('/slow')
      await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS + 1000)
      made[0].onerror?.()
      expect(cache.get('/slow').state).toBe('failed')
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
