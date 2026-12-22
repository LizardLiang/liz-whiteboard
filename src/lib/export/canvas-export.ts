import {
  EXPORT_PADDING,
  PNG_PIXEL_RATIO,
  sanitizeFilename,
} from './export-image'
import type {
  CanvasTheme,
  CardLook,
  CardRoleLabels,
  DiagramStyle,
} from '@/lib/canvas-engine/render'
import type {
  CanvasFontSpec,
  PersistentRenderTarget,
  RenderImageSource,
  RenderPaint,
} from '@/lib/canvas-engine/render-target'
import type { CanvasAssetAccess } from '@/lib/canvas-asset/url'
import type { Point } from '@/lib/canvas-engine/camera'
import type { Scene } from '@/lib/canvas-engine/scene'
import type { WorldRect } from '@/lib/canvas-engine/hit-test'
import type { ExportImageBackground, ExportImageFormat } from './export-image'
import {
  CanvasRenderTarget,
  FONT_FAMILY,
  canvasFont,
  drawImagePlaceholder,
} from '@/lib/canvas-engine/render-target'
import { canvasAssetUrl } from '@/lib/canvas-asset/url'
import { LOAD_TIMEOUT_MS, imageCache } from '@/lib/canvas-asset/image-cache'
import {
  CONNECTOR_ARROW_SIZE,
  fontSpecOf,
  layoutElementText,
  renderPersistentScene,
  textFrame,
  textOriginY,
} from '@/lib/canvas-engine/render'
import {
  CARD,
  cardHasShadow,
  cardLookOf,
  isCardShape,
} from '@/lib/canvas-engine/card-style'
import { connectorBounds } from '@/lib/canvas-engine/connector-geometry'
import { connectorPathOf } from '@/lib/canvas-engine/hit-test'
import { bounds as elementBounds } from '@/lib/canvas-engine/scene'

export const CANVAS_EXPORT_MIN_PADDING = 12
export const PNG_MAX_DIMENSION = 16_384
export const PNG_MAX_PIXELS = 67_108_864

export interface CanvasExportOptions {
  scene: Scene
  theme: CanvasTheme
  format: ExportImageFormat
  background: ExportImageBackground
  backgroundColor: string
  filename: string | null | undefined
  /** Defaults to `classic`. The export never carries flow highlight or dots. */
  diagramStyle?: DiagramStyle
  /** Translated card role names for the chip; English when absent. */
  roleLabels?: CardRoleLabels
  /** How this viewer reads uploaded images; null for a signed-in session. */
  assetAccess?: CanvasAssetAccess
}

interface SvgSerializationOptions {
  scene: Scene
  theme: CanvasTheme
  background: ExportImageBackground
  backgroundColor: string
  measureText: (text: string, spec: CanvasFontSpec) => number
  prepared?: PreparedCanvasExport
  diagramStyle?: DiagramStyle
  roleLabels?: CardRoleLabels
  /**
   * Uploaded pictures as `data:` URLs by asset id, fetched by the caller. An
   * image whose id is missing is exported as the placeholder rect.
   */
  imageHrefs?: ReadonlyMap<string, string>
}

interface PreparedCanvasExport {
  bounds: WorldRect
  connectorPaths: ReadonlyMap<string, ReadonlyArray<Point> | null>
}

function isDrawable(
  element: Scene['elements'][number],
  connectorPath: ReadonlyArray<Point> | null | undefined,
): boolean {
  if (element.connector) {
    return element.style.strokeWidth > 0 && connectorPath !== null
  }
  // A table always draws: its cells carry fills and text of their own. An
  // image is its picture.
  if (
    element.kind === 'group' ||
    element.kind === 'table' ||
    element.kind === 'image'
  ) {
    return true
  }
  if ((element.text ?? '').length > 0) return true
  return element.style.fill !== 'none' || element.style.strokeWidth > 0
}

function expandedElementBounds(
  element: Scene['elements'][number],
  connectorPath: ReadonlyArray<Point> | null | undefined,
  look?: CardLook,
): WorldRect | null {
  if (element.kind === 'text') return null
  const rect = element.connector
    ? connectorPath
      ? connectorBounds(connectorPath)
      : null
    : elementBounds(element)
  if (!rect || !isDrawable(element, connectorPath)) return null
  const outline =
    (element.connector ? CONNECTOR_ARROW_SIZE : 0) +
    element.style.strokeWidth / 2
  const groupOutline = element.kind === 'group' ? 0.5 : 0
  // A card's drop shadow reaches blur + offset beyond its rect.
  const shadow =
    look && !element.connector && isCardShape(element) && cardHasShadow(element)
      ? CARD[look.theme].shadow.blur + CARD[look.theme].shadow.offsetY
      : 0
  const expansion = Math.max(outline, groupOutline, shadow)
  return {
    x: rect.x - expansion,
    y: rect.y - expansion,
    width: rect.width + expansion * 2,
    height: rect.height + expansion * 2,
  }
}

function textBounds(
  element: Scene['elements'][number],
  measureText: (text: string, spec: CanvasFontSpec) => number,
  look?: CardLook,
): WorldRect | null {
  if (element.connector || (element.text ?? '').length === 0) return null

  const baseSpec = fontSpecOf(element.style)
  const measure = (text: string, spec?: CanvasFontSpec) =>
    measureText(text, spec ?? baseSpec)
  const layout = layoutElementText(element, measure, look)
  const frame = textFrame(element, look)
  const originY = textOriginY(element, layout, look)
  let left = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY

  for (const line of layout.lines) {
    const lineLeft = frame.x + line.carets[0]
    left = Math.min(left, lineLeft)
    // The last caret slot is the line's right edge; `width` would count a todo
    // line's hanging indent twice.
    right = Math.max(right, frame.x + line.carets[line.carets.length - 1])
  }

  if (!Number.isFinite(left) || !Number.isFinite(right)) return null
  return {
    x: left,
    y: originY,
    width: Math.max(0, right - left),
    height: layout.height,
  }
}

function prepareCanvasExport(
  scene: Scene,
  measureText: (text: string, spec: CanvasFontSpec) => number,
  look?: CardLook,
): PreparedCanvasExport {
  let left = Number.POSITIVE_INFINITY
  let top = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  let bottom = Number.NEGATIVE_INFINITY

  const connectorPaths = new Map<string, ReadonlyArray<Point> | null>()
  for (const element of scene.elements) {
    const connectorPath = element.connector
      ? connectorPathOf(scene, element)
      : undefined
    if (element.connector) connectorPaths.set(element.id, connectorPath ?? null)
    const rect = expandedElementBounds(element, connectorPath, look)
    const text = textBounds(element, measureText, look)
    for (const bounds of [rect, text]) {
      if (!bounds) continue
      left = Math.min(left, bounds.x)
      top = Math.min(top, bounds.y)
      right = Math.max(right, bounds.x + bounds.width)
      bottom = Math.max(bottom, bounds.y + bounds.height)
    }
  }

  if (![left, top, right, bottom].every(Number.isFinite)) {
    throw new Error('This canvas has nothing to export')
  }

  const contentWidth = Math.max(1, right - left)
  const contentHeight = Math.max(1, bottom - top)
  const paddingX = Math.max(
    CANVAS_EXPORT_MIN_PADDING,
    contentWidth * EXPORT_PADDING,
  )
  const paddingY = Math.max(
    CANVAS_EXPORT_MIN_PADDING,
    contentHeight * EXPORT_PADDING,
  )
  return {
    bounds: {
      x: left - paddingX,
      y: top - paddingY,
      width: contentWidth + paddingX * 2,
      height: contentHeight + paddingY * 2,
    },
    connectorPaths,
  }
}

/** Bounds of every drawable persistent element, including rendered text. */
export function canvasExportBounds(
  scene: Scene,
  measureText: (text: string, spec: CanvasFontSpec) => number,
  look?: CardLook,
): WorldRect {
  return prepareCanvasExport(scene, measureText, look).bounds
}

function xml(value: string): string {
  let valid = ''
  for (const character of value) {
    const codePoint = character.codePointAt(0)
    if (
      codePoint !== undefined &&
      (codePoint === 0x9 ||
        codePoint === 0xa ||
        codePoint === 0xd ||
        (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
        (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
        (codePoint >= 0x10000 && codePoint <= 0x10ffff))
    ) {
      valid += character
    }
  }
  return valid
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

const SAFE_HEX_COLOR = /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i
const SAFE_FUNCTION_COLOR = /^(?:rgb|rgba|hsl|hsla)\([\s\d.,%+\-/]*\)$/i
const SAFE_COLOR_KEYWORDS = new Set(['black', 'white', 'transparent'])

function svgColor(value: string | undefined, fallback: string): string {
  const normalized = value?.trim() ?? ''
  if (
    SAFE_HEX_COLOR.test(normalized) ||
    SAFE_FUNCTION_COLOR.test(normalized) ||
    SAFE_COLOR_KEYWORDS.has(normalized.toLowerCase())
  ) {
    return normalized
  }
  return fallback
}

function n(value: number): string {
  const normalized = Object.is(value, -0) ? 0 : value
  return Number(normalized.toFixed(4)).toString()
}

function paintAttributes(
  paint: RenderPaint,
  shadowFilter?: string | null,
): string {
  const fill =
    paint.fill === undefined || paint.fill === 'none'
      ? 'none'
      : svgColor(paint.fill, '#000000')
  const attributes = [
    `fill="${xml(fill)}"`,
    `stroke="${xml(paint.stroke === undefined ? 'none' : svgColor(paint.stroke, '#000000'))}"`,
  ]
  if (paint.stroke && paint.strokeWidth !== undefined) {
    attributes.push(`stroke-width="${n(paint.strokeWidth)}"`)
  }
  if (paint.lineJoin) attributes.push(`stroke-linejoin="${paint.lineJoin}"`)
  if (paint.lineCap) attributes.push(`stroke-linecap="${paint.lineCap}"`)
  if (paint.stroke && paint.dash && paint.dash.length > 0) {
    attributes.push(`stroke-dasharray="${paint.dash.map(n).join(' ')}"`)
  }
  if (shadowFilter) attributes.push(`filter="url(#${shadowFilter})"`)
  return attributes.join(' ')
}

class SvgRenderTarget implements PersistentRenderTarget {
  readonly nodes: Array<string> = []
  /** Drop-shadow filter definitions by id, emitted once in `<defs>`. */
  readonly filters = new Map<string, string>()
  private readonly filterKeys = new Map<string, string>()
  private pathData = ''
  private textData = ''
  private textFontSize = 0
  private textWeight = 'normal'
  private textStyle = 'normal'
  private textColor = ''
  private pieceColor = ''

  constructor(
    private readonly measure: (text: string, spec: CanvasFontSpec) => number,
    private readonly imageHrefs: ReadonlyMap<string, string> = new Map(),
  ) {}

  image(
    x: number,
    y: number,
    width: number,
    height: number,
    source: RenderImageSource,
  ): void {
    const href = this.imageHrefs.get(source.assetId)
    if (!href) {
      drawImagePlaceholder(this, x, y, width, height, true)
      return
    }
    this.nodes.push(
      `<image x="${n(x)}" y="${n(y)}" width="${n(width)}" height="${n(height)}" preserveAspectRatio="none" href="${xml(href)}"/>`,
    )
  }

  measureText(text: string, spec: CanvasFontSpec): number {
    return this.measure(text, spec)
  }

  /** The id of the shared shadow filter for `paint`, when it has a fill. */
  private shadowFilter(paint: RenderPaint): string | null {
    const shadow = paint.shadow
    if (!shadow || !paint.fill || paint.fill === 'none') return null
    const key = `${shadow.color}|${shadow.blur}|${shadow.offsetY}`
    let id = [...this.filters.keys()].find(
      (existing) => this.filterKeys.get(existing) === key,
    )
    if (!id) {
      id = `card-shadow-${this.filters.size + 1}`
      this.filterKeys.set(id, key)
      this.filters.set(
        id,
        `<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%"><feDropShadow dx="0" dy="${n(shadow.offsetY)}" stdDeviation="${n(shadow.blur / 2)}" flood-color="${xml(svgColor(shadow.color, '#000000'))}"/></filter>`,
      )
    }
    return id
  }

  rect(
    x: number,
    y: number,
    width: number,
    height: number,
    radius: number,
    paint: RenderPaint,
  ): void {
    const rounded = radius > 0 ? ` rx="${n(radius)}" ry="${n(radius)}"` : ''
    this.nodes.push(
      `<rect x="${n(x)}" y="${n(y)}" width="${n(width)}" height="${n(height)}"${rounded} ${paintAttributes(paint, this.shadowFilter(paint))}/>`,
    )
  }

  ellipse(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    paint: RenderPaint,
  ): void {
    this.nodes.push(
      `<ellipse cx="${n(cx)}" cy="${n(cy)}" rx="${n(rx)}" ry="${n(ry)}" ${paintAttributes(paint, this.shadowFilter(paint))}/>`,
    )
  }

  beginPath(): void {
    this.pathData = ''
  }

  moveTo(x: number, y: number): void {
    this.appendPath(`M ${n(x)} ${n(y)}`)
  }

  lineTo(x: number, y: number): void {
    this.appendPath(`L ${n(x)} ${n(y)}`)
  }

  cubicTo(
    c0x: number,
    c0y: number,
    c1x: number,
    c1y: number,
    x: number,
    y: number,
  ): void {
    this.appendPath(`C ${n(c0x)} ${n(c0y)} ${n(c1x)} ${n(c1y)} ${n(x)} ${n(y)}`)
  }

  closePath(): void {
    this.appendPath('Z')
  }

  paintPath(paint: RenderPaint): void {
    this.nodes.push(
      `<path d="${this.pathData}" ${paintAttributes(paint, this.shadowFilter(paint))}/>`,
    )
  }

  beginText(spec: CanvasFontSpec, color: string): void {
    this.textData = ''
    this.textFontSize = spec.fontSize
    this.textWeight = spec.fontWeight
    this.textStyle = spec.fontStyle
    this.textColor = color
    this.pieceColor = color
  }

  textLine(text: string, x: number, y: number): void {
    this.textData += `<tspan x="${n(x)}" y="${n(y)}">${xml(text)}</tspan>`
  }

  textPiece(
    text: string,
    x: number,
    y: number,
    spec: CanvasFontSpec,
    color: string,
  ): void {
    this.pieceColor = color
    const weight = spec.fontWeight === 'bold' ? ' font-weight="bold"' : ''
    const slant = spec.fontStyle === 'italic' ? ' font-style="italic"' : ''
    this.textData += `<tspan x="${n(x)}" y="${n(y)}" fill="${xml(svgColor(color, '#0f172a'))}" font-size="${n(spec.fontSize)}"${weight}${slant}>${xml(text)}</tspan>`
  }

  textDecoration(x: number, y: number, width: number, thickness: number): void {
    this.nodes.push(
      `<rect x="${n(x)}" y="${n(y - thickness / 2)}" width="${n(width)}" height="${n(thickness)}" fill="${xml(svgColor(this.pieceColor, '#0f172a'))}" stroke="none"/>`,
    )
  }

  endText(): void {
    const weight = this.textWeight === 'bold' ? ' font-weight="bold"' : ''
    const slant = this.textStyle === 'italic' ? ' font-style="italic"' : ''
    this.nodes.push(
      `<text fill="${xml(svgColor(this.textColor, '#0f172a'))}" font-family="${xml(FONT_FAMILY)}" font-size="${n(this.textFontSize)}"${weight}${slant} dominant-baseline="text-before-edge">${this.textData}</text>`,
    )
  }

  beginFade(alpha: number): void {
    this.nodes.push(`<g opacity="${n(alpha)}">`)
  }

  endFade(): void {
    this.nodes.push('</g>')
  }

  private appendPath(command: string): void {
    this.pathData += `${this.pathData.length === 0 ? '' : ' '}${command}`
  }
}

export function serializeCanvasSceneSvg({
  scene,
  theme,
  background,
  backgroundColor,
  measureText,
  prepared,
  diagramStyle,
  roleLabels,
  imageHrefs,
}: SvgSerializationOptions): string {
  const look = cardLookOf(diagramStyle, theme, roleLabels)
  const preparedExport =
    prepared ?? prepareCanvasExport(scene, measureText, look)
  const bounds = preparedExport.bounds
  const target = new SvgRenderTarget(measureText, imageHrefs)
  renderPersistentScene(
    target,
    scene,
    theme,
    undefined,
    undefined,
    undefined,
    preparedExport.connectorPaths,
    undefined,
    diagramStyle ?? 'classic',
    undefined,
    roleLabels,
  )
  const defsNode =
    target.filters.size > 0
      ? `<defs>${[...target.filters.values()].join('')}</defs>`
      : ''
  const backgroundNode =
    background === 'solid'
      ? `<rect data-export-background="true" x="${n(bounds.x)}" y="${n(bounds.y)}" width="${n(bounds.width)}" height="${n(bounds.height)}" fill="${xml(svgColor(backgroundColor, theme === 'dark' ? '#020617' : '#ffffff'))}"/>`
      : ''
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${n(bounds.width)}" height="${n(bounds.height)}" viewBox="${n(bounds.x)} ${n(bounds.y)} ${n(bounds.width)} ${n(bounds.height)}">`,
    defsNode,
    backgroundNode,
    ...target.nodes,
    '</svg>',
  ].join('')
}

function scratchMeasurer(): (text: string, spec: CanvasFontSpec) => number {
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas export is unavailable in this browser')
  return (text, spec) => {
    ctx.font = canvasFont(spec)
    return ctx.measureText(text).width
  }
}

/** The asset ids of every picture in the scene, each once. */
export function sceneImageAssetIds(scene: Scene): Array<string> {
  const ids = new Set<string>()
  for (const element of scene.elements) {
    if (element.image) ids.add(element.image.assetId)
  }
  return [...ids]
}

function blobDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('Could not read the image'))
    reader.readAsDataURL(blob)
  })
}

/**
 * Fetch each picture and inline it as a `data:` URL, so the SVG stands alone.
 * A picture that cannot be fetched is left out and exports as the placeholder.
 */
export async function fetchImageHrefs(
  scene: Scene,
  access: CanvasAssetAccess | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<Map<string, string>> {
  const hrefs = new Map<string, string>()
  await Promise.all(
    sceneImageAssetIds(scene).map(async (assetId) => {
      try {
        // The timeout covers the body read too, so a stalled picture is left
        // out after LOAD_TIMEOUT_MS instead of hanging the export.
        const response = await fetchImpl(canvasAssetUrl(assetId, access), {
          credentials: 'same-origin',
          signal: AbortSignal.timeout(LOAD_TIMEOUT_MS),
        })
        if (!response.ok) return
        hrefs.set(assetId, await blobDataUrl(await response.blob()))
      } catch {
        // Left out (failed or timed out): the placeholder stands in for it.
      }
    }),
  )
  return hrefs
}

function downloadBlob(blob: Blob, filename: string): void {
  const href = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.download = filename
  link.href = href
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(href)
}

function canvasBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('PNG encoding failed'))
    }, 'image/png')
  })
}

export function pngExportDimensions(bounds: WorldRect): {
  width: number
  height: number
} {
  const width = Math.ceil(bounds.width * PNG_PIXEL_RATIO)
  const height = Math.ceil(bounds.height * PNG_PIXEL_RATIO)
  if (
    width > PNG_MAX_DIMENSION ||
    height > PNG_MAX_DIMENSION ||
    width * height > PNG_MAX_PIXELS
  ) {
    throw new Error('Canvas is too large to export as PNG')
  }
  return { width, height }
}

/** Render and download a complete Canvas 2D scene. */
export async function exportCanvasScene(
  options: CanvasExportOptions,
): Promise<void> {
  const measureText = scratchMeasurer()
  const prepared = prepareCanvasExport(
    options.scene,
    measureText,
    cardLookOf(options.diagramStyle, options.theme, options.roleLabels),
  )
  const bounds = prepared.bounds
  const stem = sanitizeFilename(options.filename)

  if (options.format === 'svg') {
    const imageHrefs = await fetchImageHrefs(options.scene, options.assetAccess)
    const svg = serializeCanvasSceneSvg({
      scene: options.scene,
      theme: options.theme,
      background: options.background,
      backgroundColor: options.backgroundColor,
      measureText,
      prepared,
      diagramStyle: options.diagramStyle,
      roleLabels: options.roleLabels,
      imageHrefs,
    })
    downloadBlob(
      new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }),
      `${stem}.svg`,
    )
    return
  }

  // Every picture must be decoded before the single synchronous render below,
  // or it would export as the loading placeholder. The URLs are same-origin,
  // so the canvas stays untainted and `toBlob` keeps working.
  const imageUrlOf = (assetId: string) =>
    canvasAssetUrl(assetId, options.assetAccess)
  await Promise.all(
    sceneImageAssetIds(options.scene).map((assetId) =>
      imageCache.load(imageUrlOf(assetId)),
    ),
  )

  const canvas = document.createElement('canvas')
  const dimensions = pngExportDimensions(bounds)
  canvas.width = dimensions.width
  canvas.height = dimensions.height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas export is unavailable in this browser')
  ctx.setTransform(
    PNG_PIXEL_RATIO,
    0,
    0,
    PNG_PIXEL_RATIO,
    -bounds.x * PNG_PIXEL_RATIO,
    -bounds.y * PNG_PIXEL_RATIO,
  )
  if (options.background === 'solid') {
    ctx.fillStyle = options.backgroundColor
    ctx.fillRect(bounds.x, bounds.y, bounds.width, bounds.height)
  }
  renderPersistentScene(
    new CanvasRenderTarget(ctx, imageUrlOf),
    options.scene,
    options.theme,
    undefined,
    undefined,
    undefined,
    prepared.connectorPaths,
    undefined,
    options.diagramStyle ?? 'classic',
    undefined,
    options.roleLabels,
  )
  downloadBlob(await canvasBlob(canvas), `${stem}.png`)
}
