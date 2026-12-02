import { describe, expect, it } from 'vitest'
import {
  aspectLockedResize,
  imageAspect,
  relockImageRect,
} from './image-resize'

const START = { x: 100, y: 100, width: 300, height: 200 }
const ASPECT = 1.5

describe('aspectLockedResize', () => {
  it('keeps the ratio and the opposite corner for a south-east drag', () => {
    const { rect, axis } = aspectLockedResize(
      'se',
      START,
      { x: 700, y: 450 },
      ASPECT,
      8,
    )
    expect(axis).toBe('x')
    expect(rect.x).toBe(100)
    expect(rect.y).toBe(100)
    expect(rect.width).toBe(600)
    expect(rect.width / rect.height).toBeCloseTo(ASPECT, 6)
  })

  it('lets the vertical reach drive when it is the larger change', () => {
    const { rect, axis } = aspectLockedResize(
      'se',
      START,
      { x: 420, y: 700 },
      ASPECT,
      8,
    )
    expect(axis).toBe('y')
    expect(rect.height).toBe(600)
    expect(rect.width).toBeCloseTo(900, 6)
  })

  it('pins the south-east corner when the north-west grip is dragged', () => {
    const { rect } = aspectLockedResize('nw', START, { x: 0, y: 0 }, ASPECT, 8)
    expect(rect.x + rect.width).toBe(400)
    expect(rect.y + rect.height).toBe(300)
    expect(rect.width / rect.height).toBeCloseTo(ASPECT, 6)
  })

  it('holds the minimum on both sides instead of flipping', () => {
    const { rect } = aspectLockedResize('se', START, { x: 0, y: 0 }, 4, 8)
    expect(rect.height).toBeGreaterThanOrEqual(8)
    expect(rect.width).toBeGreaterThanOrEqual(8)
    expect(rect.width / rect.height).toBeCloseTo(4, 6)
  })
})

describe('relockImageRect', () => {
  it('re-derives the other side from a snapped driving edge', () => {
    const rect = relockImageRect(
      'se',
      START,
      { x: 100, y: 100, width: 450, height: 999 },
      'x',
      ASPECT,
      8,
    )
    expect(rect.width).toBe(450)
    expect(rect.height).toBe(300)
  })
})

describe('imageAspect', () => {
  it('is width over height, and 1 for a degenerate size', () => {
    expect(imageAspect({ naturalWidth: 1200, naturalHeight: 800 })).toBe(1.5)
    expect(imageAspect({ naturalWidth: 0, naturalHeight: 0 })).toBe(1)
  })
})
