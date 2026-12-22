import { describe, expect, it } from 'vitest'
import { canvasAssetUrl } from './url'

describe('canvasAssetUrl', () => {
  it('is the bare route for a signed-in session', () => {
    expect(canvasAssetUrl('abc', null)).toBe('/api/canvas-assets/abc')
    expect(canvasAssetUrl('abc', undefined)).toBe('/api/canvas-assets/abc')
  })

  it('carries a share token in the query', () => {
    expect(canvasAssetUrl('abc', { share: 't+k/1' })).toBe(
      '/api/canvas-assets/abc?share=t%2Bk%2F1',
    )
  })

  it('carries a render token in the query', () => {
    expect(canvasAssetUrl('abc', { render: 'x.y' })).toBe(
      '/api/canvas-assets/abc?render=x.y',
    )
  })
})
