import { describe, expect, it } from 'vitest'
import { INSERT_GAP, insertSize, planImageRow } from './insert-plan'

describe('insertSize', () => {
  it('scales a large photo so the longer side is 640', () => {
    expect(insertSize({ width: 4032, height: 3024 })).toEqual({
      width: 640,
      height: 480,
    })
  })

  it('scales a tall screenshot by its height', () => {
    expect(insertSize({ width: 1170, height: 2532 })).toEqual({
      width: 296,
      height: 640,
    })
  })

  it('never enlarges a small picture', () => {
    expect(insertSize({ width: 200, height: 100 })).toEqual({
      width: 200,
      height: 100,
    })
  })
})

describe('planImageRow', () => {
  it('centres one image on the point', () => {
    const [rect] = planImageRow([{ width: 200, height: 100 }], { x: 0, y: 0 })
    expect(rect).toEqual({ x: -100, y: -50, width: 200, height: 100 })
  })

  it('lays several in a row with the gap, centred as a whole', () => {
    const rects = planImageRow(
      [
        { width: 200, height: 100 },
        { width: 100, height: 100 },
      ],
      { x: 500, y: 300 },
    )
    expect(rects[1].x - (rects[0].x + rects[0].width)).toBe(INSERT_GAP)
    const left = rects[0].x
    const right = rects[1].x + rects[1].width
    expect((left + right) / 2).toBe(500)
  })

  it('returns nothing for no files', () => {
    expect(planImageRow([], { x: 0, y: 0 })).toEqual([])
  })
})
