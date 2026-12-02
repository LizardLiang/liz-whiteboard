// Regenerates the PNG fixtures canvas-image.spec.ts uploads. Run with Bun:
//   bun run e2e/fixtures/make-image-fixtures.ts
// Output is deterministic (no random source), so a regenerated file only
// differs in git if this script changes.
import { deflateSync } from 'node:zlib'
import { writeFileSync } from 'node:fs'

type Rgb = [number, number, number]

function crc32(buf: Uint8Array): number {
  let c = ~0
  for (const byte of buf) {
    c ^= byte
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return ~c >>> 0
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const out = Buffer.alloc(8 + data.length + 4)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), 4 + body.length)
  return out
}

function encodePng(
  width: number,
  height: number,
  pixel: (x: number, y: number) => Rgb,
) {
  const stride = width * 3
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(stride)
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y)
      row[x * 3] = r
      row[x * 3 + 1] = g
      row[x * 3 + 2] = b
    }
    // Filter 1 (Sub) keeps smooth gradients small.
    raw[y * (stride + 1)] = 1
    for (let i = 0; i < stride; i++) {
      raw[y * (stride + 1) + 1 + i] = (row[i] - (i >= 3 ? row[i - 3] : 0)) & 255
    }
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head[8] = 8
  head[9] = 2
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
]
const clamp = (rgb: Rgb): Rgb =>
  rgb.map((v) => Math.max(0, Math.min(255, Math.round(v)))) as Rgb

// 1200x800: dusk landscape, sky gradient, a sun, two soft hills.
writeFileSync(
  new URL('./landscape.png', import.meta.url),
  encodePng(1200, 800, (x, y) => {
    const sky = mix([24, 40, 96], [250, 170, 110], y / 560)
    const sun = Math.exp(-(((x - 820) / 150) ** 2 + ((y - 420) / 150) ** 2))
    let rgb: Rgb = mix(sky, [255, 235, 180], sun * 0.85)
    const hill1 = 560 + 50 * Math.sin(x / 190)
    const hill2 = 640 + 40 * Math.sin(x / 130 + 2)
    if (y > hill1) rgb = mix([40, 60, 70], [14, 24, 34], (y - hill1) / 240)
    if (y > hill2) rgb = mix([18, 38, 30], [6, 14, 12], (y - hill2) / 160)
    return clamp(rgb)
  }),
)

// 390x844: a phone screenshot, status bar, header, list rows.
writeFileSync(
  new URL('./phone-screenshot.png', import.meta.url),
  encodePng(390, 844, (x, y) => {
    if (y < 44) return [17, 24, 39]
    if (y < 104)
      return mix([37, 99, 235], [79, 70, 229], x / 390).map(Math.round) as Rgb
    const rowIndex = Math.floor((y - 104) / 92)
    const inRow = (y - 104) % 92
    if (inRow < 2) return [229, 231, 235]
    const avatar = (x - 44) ** 2 + (inRow - 46) ** 2 < 26 * 26
    if (avatar)
      return clamp(mix([251, 146, 60], [244, 63, 94], (rowIndex % 5) / 4))
    if (
      x > 90 &&
      x < 90 + 200 - (rowIndex % 4) * 30 &&
      inRow > 26 &&
      inRow < 38
    )
      return [31, 41, 55]
    if (
      x > 90 &&
      x < 90 + 260 - (rowIndex % 3) * 40 &&
      inRow > 52 &&
      inRow < 62
    )
      return [156, 163, 175]
    return [249, 250, 251]
  }),
)
