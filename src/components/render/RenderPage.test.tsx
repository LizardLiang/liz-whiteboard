// @vitest-environment jsdom
// src/components/render/RenderPage.test.tsx
// The render page must report ready even when one uploaded picture never
// loads: the image cache times the load out, and readiness waits only that long.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import { RenderRoot } from './RenderPage'
import type * as ImageCacheModule from '@/lib/canvas-asset/image-cache'
import {
  LOAD_TIMEOUT_MS,
  createImageCache,
} from '@/lib/canvas-asset/image-cache'

const cache = vi.hoisted((): { current: unknown } => ({ current: null }))

vi.mock('@/hooks/use-theme', () => ({
  useTheme: () => ({ setTheme: () => {}, resolvedTheme: 'light' }),
}))

vi.mock('@/lib/canvas-asset/image-cache', async (importOriginal) => {
  const actual =
    await importOriginal<typeof ImageCacheModule>()
  const made = actual.createImageCache(
    () =>
      ({
        src: '',
        decoding: '',
        onload: null,
        onerror: null,
      }),
  )
  cache.current = made
  return { ...actual, imageCache: made }
})

const plan = {
  worldRect: { x: 0, y: 0, width: 100, height: 100 },
  tileGrid: null,
} as never

describe('RenderRoot readiness with a picture that never loads', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready: Promise.resolve() },
    })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('settles once the load times out, in under 15 s', async () => {
    expect(createImageCache).toBeTypeOf('function')
    const imageCache = cache.current as ReturnType<typeof createImageCache>
    imageCache.get('/api/canvas-assets/never')

    const { container } = render(
      <RenderRoot theme="light" plan={plan}>
        <div />
      </RenderRoot>,
    )
    const root = () => container.querySelector('[data-render-root]')!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS - 500)
    })
    expect(root().getAttribute('data-render-ready')).toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(LOAD_TIMEOUT_MS).toBeLessThan(15_000)
    expect(root().getAttribute('data-render-ready')).toBe('true')
    expect(imageCache.pending()).toBe(0)
  })
})
