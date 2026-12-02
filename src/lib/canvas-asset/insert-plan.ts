// src/lib/canvas-asset/insert-plan.ts
// Where and how big freshly uploaded images land on the board. Pure.

import type { Point } from '@/lib/canvas-engine/camera'
import type { WorldRect } from '@/lib/canvas-engine/hit-test'

/** The longer side of a new image, in world units, at most. */
export const INSERT_MAX_SIDE = 640

/** Gap between images inserted together, in world units. */
export const INSERT_GAP = 24

/** The natural size scaled down so the longer side is at most `INSERT_MAX_SIDE`. */
export function insertSize(natural: { width: number; height: number }): {
  width: number
  height: number
} {
  const longer = Math.max(natural.width, natural.height)
  const scale = longer > INSERT_MAX_SIDE ? INSERT_MAX_SIDE / longer : 1
  return {
    width: Math.max(1, Math.round(natural.width * scale)),
    height: Math.max(1, Math.round(natural.height * scale)),
  }
}

/**
 * One row of rects, left to right with `INSERT_GAP` between them, centred on
 * `centre`, each vertically centred on the same line.
 */
export function planImageRow(
  sizes: ReadonlyArray<{ width: number; height: number }>,
  centre: Point,
): Array<WorldRect> {
  if (sizes.length === 0) return []
  const total =
    sizes.reduce((sum, size) => sum + size.width, 0) +
    INSERT_GAP * (sizes.length - 1)
  let x = centre.x - total / 2
  return sizes.map((size) => {
    const rect = {
      x: Math.round(x),
      y: Math.round(centre.y - size.height / 2),
      width: size.width,
      height: size.height,
    }
    x += size.width + INSERT_GAP
    return rect
  })
}
