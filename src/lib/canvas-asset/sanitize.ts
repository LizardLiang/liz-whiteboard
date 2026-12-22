// src/lib/canvas-asset/sanitize.ts
// Re-draws an uploaded image so that only pixels survive. The file is decoded
// and encoded again in the same format with no metadata, so a ZIP appended to
// a PNG, a script in a text chunk, EXIF/GPS tags and ICC/XMP blocks do not
// reach the stored bytes. EXIF orientation is applied to the pixels before it
// is dropped, so a phone photo stays upright.
//
// `sharp` is imported lazily: it is a native module, and the callers need to
// tell "the module did not load" (SanitizerUnavailableError, a server fault)
// apart from "this file is not an image" (ImageDecodeError, a client fault).

import type SharpFn from 'sharp'
import type { AssetMime } from './handlers'

/** The file could not be decoded as an image of its declared type. */
export class ImageDecodeError extends Error {
  /** True when the image has more pixels than the decoder may open. */
  readonly tooLarge: boolean

  constructor(message: string, tooLarge = false) {
    super(message)
    this.name = 'ImageDecodeError'
    this.tooLarge = tooLarge
  }
}

/** The image decoder (`sharp`) failed to load on this machine. */
export class SanitizerUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'SanitizerUnavailableError'
  }
}

/** The most pixels one image may hold. Guards against decompression bombs. */
export const MAX_INPUT_PIXELS = 100_000_000

export interface SanitizedImage {
  bytes: Uint8Array<ArrayBuffer>
  width: number
  height: number
}

type SharpModule = typeof SharpFn

/** Load `sharp`, or throw SanitizerUnavailableError. */
export async function loadSharp(): Promise<SharpModule> {
  try {
    const mod: unknown = await import('sharp')
    const fn = (mod as { default?: SharpModule }).default ?? mod
    return fn as SharpModule
  } catch (error) {
    throw new SanitizerUnavailableError('The image decoder is unavailable.', {
      cause: error,
    })
  }
}

/**
 * Decode `bytes` and encode them again as `mime`, with no metadata.
 * `mime` must be the type `sniffImageMime` found, so the format never changes.
 */
export async function sanitizeImage(
  bytes: Uint8Array,
  mime: AssetMime,
): Promise<SanitizedImage> {
  const sharp = await loadSharp()
  try {
    const animated = mime === 'image/gif'
    let pipeline = sharp(bytes, {
      limitInputPixels: MAX_INPUT_PIXELS,
      animated,
      failOn: 'error',
    }).rotate()
    switch (mime) {
      case 'image/png':
        pipeline = pipeline.png({ compressionLevel: 9 })
        break
      case 'image/jpeg':
        pipeline = pipeline.jpeg({ quality: 90, mozjpeg: true })
        break
      case 'image/webp':
        pipeline = pipeline.webp({ quality: 90 })
        break
      case 'image/gif':
        pipeline = pipeline.gif()
        break
    }
    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true })
    const height = animated && info.pageHeight ? info.pageHeight : info.height
    return {
      bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice(),
      width: info.width,
      height,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ImageDecodeError(
      message,
      /pixel limit|exceeds pixel limit/i.test(message),
    )
  }
}
