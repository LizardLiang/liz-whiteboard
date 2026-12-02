// src/lib/canvas-engine/image-resize.ts
// Corner resize of an image element with its aspect ratio locked.
//
// The ratio is the picture's natural width over natural height, not the
// element's current size, so a rounding error in one resize cannot compound
// into the next. The corner opposite the dragged grip stays where it is.

import type { WorldRect } from './hit-test'
import type { ResizeHandle } from './render'

export type ImageAxis = 'x' | 'y'

export interface LockedImageResize {
  rect: WorldRect
  /** The axis the pointer drives; the other follows through the ratio. */
  axis: ImageAxis
}

/** `naturalWidth / naturalHeight`, or 1 for a degenerate size. */
export function imageAspect(image: {
  naturalWidth: number
  naturalHeight: number
}): number {
  return image.naturalWidth > 0 && image.naturalHeight > 0
    ? image.naturalWidth / image.naturalHeight
    : 1
}

/**
 * The rect of size `width` x `height` whose corner opposite `handle` sits where
 * it did in `start`.
 */
export function anchoredImageRect(
  handle: ResizeHandle,
  start: WorldRect,
  width: number,
  height: number,
): WorldRect {
  const x = handle.includes('w') ? start.x + start.width - width : start.x
  const y = handle.includes('n') ? start.y + start.height - height : start.y
  return { x, y, width, height }
}

/** The size that keeps `aspect` when `axis` is `size` long. */
export function sizeForAxis(
  axis: ImageAxis,
  size: number,
  aspect: number,
): { width: number; height: number } {
  return axis === 'x'
    ? { width: size, height: size / aspect }
    : { width: size * aspect, height: size }
}

/**
 * New bounds for a corner drag. The axis whose relative change is larger
 * drives the size. The result never gets smaller than `minSize` on either
 * side, and a corner dragged past the opposite one holds the minimum rather
 * than flipping.
 */
export function aspectLockedResize(
  handle: ResizeHandle,
  start: WorldRect,
  world: { x: number; y: number },
  aspect: number,
  minSize: number,
): LockedImageResize {
  const anchorX = handle.includes('w') ? start.x + start.width : start.x
  const anchorY = handle.includes('n') ? start.y + start.height : start.y
  const reachX = handle.includes('w') ? anchorX - world.x : world.x - anchorX
  const reachY = handle.includes('n') ? anchorY - world.y : world.y - anchorY
  const axis: ImageAxis =
    reachX / start.width >= reachY / start.height ? 'x' : 'y'
  const floor =
    axis === 'x'
      ? Math.max(minSize, minSize * aspect)
      : Math.max(minSize, minSize / aspect)
  const size = Math.max(floor, axis === 'x' ? reachX : reachY)
  const { width, height } = sizeForAxis(axis, size, aspect)
  return { rect: anchoredImageRect(handle, start, width, height), axis }
}

/**
 * Re-derive the rect after alignment snapping moved the driving edge: the
 * driving size is read back from `snapped`, and the other side follows the
 * ratio again. The other axis is never snapped, so the ratio holds.
 */
export function relockImageRect(
  handle: ResizeHandle,
  start: WorldRect,
  snapped: WorldRect,
  axis: ImageAxis,
  aspect: number,
  minSize: number,
): WorldRect {
  const floor =
    axis === 'x'
      ? Math.max(minSize, minSize * aspect)
      : Math.max(minSize, minSize / aspect)
  const size = Math.max(floor, axis === 'x' ? snapped.width : snapped.height)
  const { width, height } = sizeForAxis(axis, size, aspect)
  return anchoredImageRect(handle, start, width, height)
}
