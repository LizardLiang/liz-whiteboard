// src/lib/canvas-asset/image-cache.ts
// A URL-keyed cache of decoded images for the canvas draw loop.
//
// The draw loop is synchronous, so it cannot wait for a picture. It asks
// `get(url)`, which starts the load on the first call and answers
// `loading` until the browser has decoded the bytes. Every settle (ready or
// failed) notifies the subscribers, and the board redraws.

export type ImageState = 'loading' | 'ready' | 'failed'

export interface ImageEntry {
  state: ImageState
  /** Present when `state` is `ready`. */
  image: CanvasImageSource | null
}

/** How long export, render readiness and `settled` wait on a load. */
export const LOAD_TIMEOUT_MS = 8_000

/** How long a failed load stays failed before the next draw tries it again. */
export const FAILED_RETRY_MS = 10_000

type ImageLike = {
  decoding: string
  src: string
  onload: (() => void) | null
  onerror: (() => void) | null
  decode?: () => Promise<void>
}

export interface ImageCache {
  /** The entry for `url`; starts the load when the URL is new. */
  get: (url: string) => ImageEntry
  /** Resolves once `url` is ready or failed. */
  load: (url: string) => Promise<ImageEntry>
  /** Called after every load settles. Returns the unsubscribe function. */
  subscribe: (listener: () => void) => () => void
  /** Resolves once no load is in flight, including loads started meanwhile. */
  settled: () => Promise<void>
  /** How many loads are in flight. */
  pending: () => number
}

interface Slot {
  entry: ImageEntry
  failedAt: number
  waiters: Array<(entry: ImageEntry) => void>
  /** The image element of the load in flight; a stale one is ignored. */
  current: ImageLike | null
  timer: ReturnType<typeof setTimeout> | null
  /** The deadline passed: waiters are released, the load still runs. */
  expired: boolean
}

export function createImageCache(
  makeImage: () => ImageLike = () => new Image() as unknown as ImageLike,
  now: () => number = () => Date.now(),
): ImageCache {
  const slots = new Map<string, Slot>()
  const listeners = new Set<() => void>()
  const idle: Array<() => void> = []

  const pending = () => {
    let count = 0
    for (const slot of slots.values()) {
      if (slot.entry.state === 'loading' && !slot.expired) count += 1
    }
    return count
  }

  const releaseIdle = () => {
    if (pending() === 0) {
      for (const resolve of idle.splice(0)) resolve()
    }
  }

  /** The deadline: free everyone who waits, but let the load carry on. */
  const expire = (slot: Slot, image: ImageLike) => {
    if (slot.entry.state !== 'loading' || slot.current !== image) return
    slot.timer = null
    slot.expired = true
    for (const resolve of slot.waiters.splice(0)) resolve(slot.entry)
    releaseIdle()
  }

  const settle = (slot: Slot, image: ImageLike, ok: boolean) => {
    if (slot.entry.state !== 'loading' || slot.current !== image) return
    if (slot.timer !== null) clearTimeout(slot.timer)
    slot.timer = null
    slot.entry = ok
      ? { state: 'ready', image: image as unknown as CanvasImageSource }
      : { state: 'failed', image: null }
    slot.failedAt = ok ? 0 : now()
    for (const resolve of slot.waiters.splice(0)) resolve(slot.entry)
    for (const listener of [...listeners]) listener()
    releaseIdle()
  }

  const start = (url: string, slot: Slot) => {
    const image = makeImage()
    slot.entry = { state: 'loading', image: null }
    if (slot.timer !== null) clearTimeout(slot.timer)
    slot.current = image
    // A request that never answers must not leave the board, the export or the
    // render page waiting on a picture for ever.
    slot.expired = false
    slot.timer = setTimeout(() => expire(slot, image), LOAD_TIMEOUT_MS)
    image.decoding = 'async'
    image.onload = () => {
      if (typeof image.decode !== 'function') {
        settle(slot, image, true)
        return
      }
      image.decode().then(
        () => settle(slot, image, true),
        () => settle(slot, image, false),
      )
    }
    image.onerror = () => settle(slot, image, false)
    image.src = url
  }

  const get = (url: string): ImageEntry => {
    let slot = slots.get(url)
    if (!slot) {
      slot = {
        entry: { state: 'loading', image: null },
        failedAt: 0,
        waiters: [],
        current: null,
        timer: null,
        expired: false,
      }
      slots.set(url, slot)
      start(url, slot)
    } else if (
      slot.entry.state === 'failed' &&
      now() - slot.failedAt >= FAILED_RETRY_MS
    ) {
      start(url, slot)
    }
    return slot.entry
  }

  return {
    get,
    load: (url) => {
      const entry = get(url)
      if (entry.state !== 'loading') return Promise.resolve(entry)
      const slot = slots.get(url) as Slot
      if (slot.expired) return Promise.resolve(entry)
      return new Promise((resolve) => slot.waiters.push(resolve))
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    settled: () =>
      pending() === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => idle.push(resolve)),
    pending,
  }
}

/** The cache the board, the export and the render page share. */
export const imageCache: ImageCache = createImageCache()
