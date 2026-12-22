import { textCachesFor } from './text-cache'
import type { Point } from './camera'
import type { CanvasFontStyle, CanvasFontWeight } from './scene'
import type { TextCaches } from './text-cache'
import { imageCache } from '@/lib/canvas-asset/image-cache'

export type RenderPathCommand =
  | { kind: 'move'; point: Point }
  | { kind: 'line'; point: Point }
  | { kind: 'cubic'; c0: Point; c1: Point; to: Point }
  | { kind: 'close' }

export interface RenderPaint {
  fill?: string
  stroke?: string
  strokeWidth?: number
  lineJoin?: CanvasLineJoin
  lineCap?: CanvasLineCap
  /** Dash pattern for the stroke, in world units. */
  dash?: Array<number>
  /** Soft drop shadow under the fill, with blur and offset in world units. */
  shadow?: RenderShadow
}

export interface RenderShadow {
  color: string
  blur: number
  offsetY: number
}

export interface RenderTextLine {
  text: string
  x: number
  y: number
}

/**
 * Everything that changes a glyph's width. Measuring, drawing, the caret and
 * export all take this one shape, so a font change cannot reach one of them
 * and miss another.
 */
export interface CanvasFontSpec {
  fontSize: number
  fontWeight: CanvasFontWeight
  fontStyle: CanvasFontStyle
}

/** The picture an `image` primitive draws: the stored upload's id. */
export interface RenderImageSource {
  assetId: string
}

/**
 * Persistent scene primitives. Geometry and layout are decided by the engine;
 * targets only translate those decisions to a concrete output format.
 */
export interface PersistentRenderTarget {
  /**
   * Cross-frame caches for text measured with this target's real font engine.
   * Absent on targets whose measurer is not stable across frames (SVG export,
   * test stubs), which then lay text out afresh every time.
   */
  textCaches?: TextCaches
  measureText: (text: string, spec: CanvasFontSpec) => number
  rect: (
    x: number,
    y: number,
    width: number,
    height: number,
    radius: number,
    paint: RenderPaint,
  ) => void
  ellipse: (
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    paint: RenderPaint,
  ) => void
  /**
   * A picture stretched over a world rect. A target that cannot show the
   * picture (still loading, failed, no bytes) draws the placeholder instead:
   * see `drawImagePlaceholder`.
   */
  image: (
    x: number,
    y: number,
    width: number,
    height: number,
    source: RenderImageSource,
  ) => void
  beginPath: () => void
  moveTo: (x: number, y: number) => void
  lineTo: (x: number, y: number) => void
  cubicTo: (
    c0x: number,
    c0y: number,
    c1x: number,
    c1y: number,
    x: number,
    y: number,
  ) => void
  closePath: () => void
  paintPath: (paint: RenderPaint) => void
  beginText: (spec: CanvasFontSpec, color: string) => void
  textLine: (text: string, x: number, y: number) => void
  /** A stretch of a line in its own font and colour, for run-styled labels. */
  textPiece: (
    text: string,
    x: number,
    y: number,
    spec: CanvasFontSpec,
    color: string,
  ) => void
  /** A horizontal underline or strikethrough bar for the line just drawn. */
  textDecoration: (
    x: number,
    y: number,
    width: number,
    thickness: number,
  ) => void
  endText: () => void
  /** Draw everything until `endFade` at `alpha` times its normal opacity. */
  beginFade: (alpha: number) => void
  endFade: () => void
}

export const FONT_FAMILY =
  'system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", "Noto Sans CJK TC", sans-serif'

export function canvasFont(spec: CanvasFontSpec): string {
  const style = spec.fontStyle === 'italic' ? 'italic ' : ''
  const weight = spec.fontWeight === 'bold' ? 'bold ' : ''
  return `${style}${weight}${spec.fontSize}px ${FONT_FAMILY}`
}

const PLACEHOLDER_FILL = 'rgba(148, 163, 184, 0.22)'
const PLACEHOLDER_STROKE = 'rgba(148, 163, 184, 0.7)'

/**
 * What stands in for a picture that is not on screen yet. A soft grey rect
 * while it loads; the same rect with a picture glyph and a slash through it
 * when it failed. Drawn through the shared primitives, so the canvas and the
 * SVG export show the same thing.
 */
export function drawImagePlaceholder(
  target: PersistentRenderTarget,
  x: number,
  y: number,
  width: number,
  height: number,
  failed: boolean,
): void {
  target.rect(x, y, width, height, 4, {
    fill: PLACEHOLDER_FILL,
    stroke: failed ? PLACEHOLDER_STROKE : undefined,
    strokeWidth: failed ? 1 : undefined,
  })
  if (!failed) return
  const side = Math.min(48, Math.max(0, Math.min(width, height) * 0.4))
  if (side < 12) return
  const left = x + (width - side) / 2
  const top = y + (height - side) / 2
  target.rect(left, top, side, side, side * 0.1, {
    stroke: PLACEHOLDER_STROKE,
    strokeWidth: 2,
  })
  target.ellipse(
    left + side * 0.32,
    top + side * 0.34,
    side * 0.09,
    side * 0.09,
    {
      fill: PLACEHOLDER_STROKE,
    },
  )
  target.beginPath()
  target.moveTo(left + side * 0.1, top + side * 0.85)
  target.lineTo(left + side * 0.4, top + side * 0.55)
  target.lineTo(left + side * 0.6, top + side * 0.72)
  target.lineTo(left + side * 0.72, top + side * 0.6)
  target.lineTo(left + side * 0.9, top + side * 0.85)
  target.paintPath({
    stroke: PLACEHOLDER_STROKE,
    strokeWidth: 2,
    lineJoin: 'round',
    lineCap: 'round',
  })
  target.beginPath()
  target.moveTo(left - side * 0.12, top + side * 1.12)
  target.lineTo(left + side * 1.12, top - side * 0.12)
  target.paintPath({
    stroke: PLACEHOLDER_STROKE,
    strokeWidth: 2,
    lineCap: 'round',
  })
}

export class CanvasRenderTarget implements PersistentRenderTarget {
  private readonly alphas: Array<number> = []

  /**
   * Cross-frame text caches for this context. A target is built per frame, so
   * the caches hang off the context, not the target.
   */
  readonly textCaches: TextCaches

  /**
   * `imageUrlOf` turns a stored upload's id into the URL this viewer may read
   * it from (a share or render token rides in it). Without it no picture can
   * load, and every image element draws its placeholder.
   */
  constructor(
    private readonly ctx: CanvasRenderingContext2D,
    private readonly imageUrlOf?: (assetId: string) => string,
  ) {
    this.textCaches = textCachesFor(ctx)
  }

  image(
    x: number,
    y: number,
    width: number,
    height: number,
    source: RenderImageSource,
  ): void {
    const entry = this.imageUrlOf
      ? imageCache.get(this.imageUrlOf(source.assetId))
      : { state: 'failed' as const, image: null }
    if (entry.state === 'ready' && entry.image) {
      this.ctx.imageSmoothingEnabled = true
      this.ctx.imageSmoothingQuality = 'high'
      this.ctx.drawImage(entry.image, x, y, width, height)
      return
    }
    drawImagePlaceholder(this, x, y, width, height, entry.state === 'failed')
  }

  measureText(text: string, spec: CanvasFontSpec): number {
    const font = canvasFont(spec)
    return this.textCaches.width(font, text, () => {
      this.ctx.font = font
      return this.ctx.measureText(text).width
    })
  }

  rect(
    x: number,
    y: number,
    width: number,
    height: number,
    radius: number,
    paint: RenderPaint,
  ): void {
    if (radius <= 0) {
      if (paint.fill && paint.fill !== 'none') {
        this.ctx.fillStyle = paint.fill
        this.applyShadow(paint.shadow)
        this.ctx.fillRect(x, y, width, height)
        this.clearShadow(paint.shadow)
      }
      if (paint.stroke && (paint.strokeWidth ?? 0) > 0) {
        this.ctx.strokeStyle = paint.stroke
        this.ctx.lineWidth = paint.strokeWidth ?? 1
        this.applyDash(paint.dash)
        this.ctx.strokeRect(x, y, width, height)
        this.clearDash(paint.dash)
      }
      return
    }

    const right = x + width
    const bottom = y + height
    this.ctx.beginPath()
    this.ctx.moveTo(x + radius, y)
    this.ctx.lineTo(right - radius, y)
    this.ctx.arcTo(right, y, right, y + radius, radius)
    this.ctx.lineTo(right, bottom - radius)
    this.ctx.arcTo(right, bottom, right - radius, bottom, radius)
    this.ctx.lineTo(x + radius, bottom)
    this.ctx.arcTo(x, bottom, x, bottom - radius, radius)
    this.ctx.lineTo(x, y + radius)
    this.ctx.arcTo(x, y, x + radius, y, radius)
    this.ctx.closePath()
    this.paint(paint)
  }

  ellipse(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    paint: RenderPaint,
  ): void {
    this.ctx.beginPath()
    this.ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2)
    this.ctx.closePath()
    this.paint(paint)
  }

  beginPath(): void {
    this.ctx.beginPath()
  }

  moveTo(x: number, y: number): void {
    this.ctx.moveTo(x, y)
  }

  lineTo(x: number, y: number): void {
    this.ctx.lineTo(x, y)
  }

  cubicTo(
    c0x: number,
    c0y: number,
    c1x: number,
    c1y: number,
    x: number,
    y: number,
  ): void {
    this.ctx.bezierCurveTo(c0x, c0y, c1x, c1y, x, y)
  }

  closePath(): void {
    this.ctx.closePath()
  }

  paintPath(paint: RenderPaint): void {
    this.paint(paint)
  }

  beginText(spec: CanvasFontSpec, color: string): void {
    this.ctx.fillStyle = color
    this.ctx.font = canvasFont(spec)
    this.ctx.textBaseline = 'top'
    this.ctx.textAlign = 'left'
  }

  textLine(text: string, x: number, y: number): void {
    this.ctx.fillText(text, x, y)
  }

  textPiece(
    text: string,
    x: number,
    y: number,
    spec: CanvasFontSpec,
    color: string,
  ): void {
    this.ctx.fillStyle = color
    this.ctx.font = canvasFont(spec)
    this.ctx.fillText(text, x, y)
  }

  textDecoration(x: number, y: number, width: number, thickness: number): void {
    this.ctx.fillRect(x, y - thickness / 2, width, thickness)
  }

  endText(): void {
    // Canvas text is emitted one line at a time, so there is no group to close.
  }

  beginFade(alpha: number): void {
    this.alphas.push(this.ctx.globalAlpha)
    this.ctx.globalAlpha *= alpha
  }

  endFade(): void {
    this.ctx.globalAlpha = this.alphas.pop() ?? 1
  }

  /**
   * Canvas shadows ignore the context transform, so blur and offset are
   * scaled by the current zoom (the transform's x scale, device ratio
   * included) to keep them in world units like every stroke width.
   */
  private applyShadow(shadow: RenderShadow | undefined): void {
    if (!shadow) return
    const scale =
      typeof this.ctx.getTransform === 'function'
        ? Math.abs(this.ctx.getTransform().a) || 1
        : 1
    this.ctx.shadowColor = shadow.color
    this.ctx.shadowBlur = shadow.blur * scale
    this.ctx.shadowOffsetX = 0
    this.ctx.shadowOffsetY = shadow.offsetY * scale
  }

  private clearShadow(shadow: RenderShadow | undefined): void {
    if (!shadow) return
    this.ctx.shadowColor = 'rgba(0, 0, 0, 0)'
    this.ctx.shadowBlur = 0
    this.ctx.shadowOffsetY = 0
  }

  private applyDash(dash: Array<number> | undefined): void {
    if (dash && dash.length > 0) this.ctx.setLineDash(dash)
  }

  private clearDash(dash: Array<number> | undefined): void {
    if (dash && dash.length > 0) this.ctx.setLineDash([])
  }

  private paint(paint: RenderPaint): void {
    if (paint.fill && paint.fill !== 'none') {
      this.ctx.fillStyle = paint.fill
      this.applyShadow(paint.shadow)
      this.ctx.fill()
      this.clearShadow(paint.shadow)
    }
    if (paint.stroke && (paint.strokeWidth ?? 0) > 0) {
      const priorJoin = this.ctx.lineJoin
      const priorCap = this.ctx.lineCap
      this.ctx.strokeStyle = paint.stroke
      this.ctx.lineWidth = paint.strokeWidth ?? 1
      if (paint.lineJoin) this.ctx.lineJoin = paint.lineJoin
      if (paint.lineCap) this.ctx.lineCap = paint.lineCap
      this.applyDash(paint.dash)
      this.ctx.stroke()
      this.clearDash(paint.dash)
      this.ctx.lineJoin = priorJoin
      this.ctx.lineCap = priorCap
    }
  }
}
