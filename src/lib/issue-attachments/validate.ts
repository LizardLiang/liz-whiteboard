// src/lib/issue-attachments/validate.ts
// Decides what an uploaded attachment is, from its bytes. Pure: no filesystem,
// no database. Refuses every format a browser would run as a document (SVG,
// HTML, XHTML, XML) and any file whose bytes disagree with the image type it
// claims. Everything else is an inert `file`.

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024
/** The policy an attachment download is served with: nothing in it may run. */
export const DOWNLOAD_CSP = "sandbox; default-src 'none'"

/** Where an attachment is uploaded. */
export const ATTACHMENT_UPLOAD_PATH = '/api/issue-attachments'

/** Largest upload body: the file plus its multipart framing. */
export const MAX_ATTACHMENT_UPLOAD_BODY_BYTES =
  MAX_ATTACHMENT_BYTES + 1024 * 1024

/** Raster images that may render inline. Their type is verified by magic bytes. */
export const INLINE_IMAGE_MIMES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
] as const

export type InlineImageMime = (typeof INLINE_IMAGE_MIMES)[number]

const INLINE_IMAGE_SET: ReadonlySet<string> = new Set(INLINE_IMAGE_MIMES)

export function isInlineImageMime(mime: string): mime is InlineImageMime {
  return INLINE_IMAGE_SET.has(mime)
}

export const FILE_FALLBACK_MIME = 'application/octet-stream'

export class AttachmentRejectedError extends Error {
  constructor(
    message: string,
    readonly status: 413 | 415 | 400 | 507 = 415,
  ) {
    super(message)
    this.name = 'AttachmentRejectedError'
  }
}

export interface ClassifiedAttachment {
  kind: 'image' | 'file'
  /** An inline image mime for kind `image`, otherwise `application/octet-stream`. */
  mimeType: string
  fileName: string
}

const REFUSED_EXTENSIONS: ReadonlySet<string> = new Set([
  'svg',
  'svgz',
  'html',
  'htm',
  'xhtml',
  'xht',
  'shtml',
  'xml',
  'xsl',
  'xslt',
  'mht',
  'mhtml',
])

const REFUSED_MIMES: ReadonlySet<string> = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'text/xml',
  'application/xml',
  'text/xsl',
  'multipart/related',
])

const EXTENSION_IMAGE: Partial<Record<string, InlineImageMime>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
}

/** Spellings browsers send for the same image type. */
const MIME_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png',
}

/** A document-looking start of file, after a BOM and leading whitespace. */
const DOCUMENT_START =
  /^<(\?xml|svg|!doctype|html|head|body|script|iframe|xml|!--)/

/**
 * Control and format characters: C0/C1 controls, bidi overrides and isolates (U+202A..202E,
 * U+2066..2069), zero-width characters, and the line and paragraph separators. A name with
 * U+202E reads reversed, which turns `invoice<U+202E>fdp.exe` into "invoiceexe.pdf".
 */
const UNSAFE_NAME_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu

/** The last path segment, without control or bidi characters, at most 255 characters. */
export function sanitizeFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? ''
  const out = base.replace(UNSAFE_NAME_CHARS, '').trim().slice(0, 255).trim()
  return out.length > 0 ? out : 'attachment'
}

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  return dot < 0 ? '' : fileName.slice(dot + 1).toLowerCase()
}

function startsWith(bytes: Uint8Array, signature: Array<number>, at = 0) {
  if (bytes.length < at + signature.length) return false
  return signature.every((value, index) => bytes[at + index] === value)
}

function ascii(bytes: Uint8Array, from: number, to: number): string {
  let out = ''
  for (let i = from; i < Math.min(to, bytes.length); i++)
    out += String.fromCharCode(bytes[i])
  return out
}

/** The raster image type the bytes really are, or null. */
export function detectImageMime(bytes: Uint8Array): InlineImageMime | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return 'image/png'
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  const head6 = ascii(bytes, 0, 6)
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif'
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP')
    return 'image/webp'
  if (ascii(bytes, 4, 8) === 'ftyp') {
    const major = ascii(bytes, 8, 12)
    if (major === 'avif' || major === 'avis') return 'image/avif'
    // Compatible brands follow the major brand in 4-byte slots.
    const boxEnd = Math.min(bytes.length, 64)
    for (let at = 16; at + 4 <= boxEnd; at += 4) {
      const brand = ascii(bytes, at, at + 4)
      if (brand === 'avif' || brand === 'avis') return 'image/avif'
    }
  }
  return null
}

function looksLikeDocument(bytes: Uint8Array): boolean {
  let start = 0
  // UTF-8 BOM
  if (startsWith(bytes, [0xef, 0xbb, 0xbf])) start = 3
  // UTF-16 text cannot be read as ASCII; a NUL byte early on marks it.
  const head = ascii(bytes, start, start + 512)
  const trimmed = head.replace(/^[\s\0]+/, '').replace(/\0/g, '')
  return DOCUMENT_START.test(trimmed.toLowerCase())
}

/**
 * Classify an upload or throw AttachmentRejectedError. Nothing is stored before
 * this returns.
 */
export function classifyAttachment(input: {
  fileName: string
  claimedMime: string
  bytes: Uint8Array
}): ClassifiedAttachment {
  if (input.bytes.length === 0)
    throw new AttachmentRejectedError('The file is empty.', 400)
  if (input.bytes.length > MAX_ATTACHMENT_BYTES)
    throw new AttachmentRejectedError('The file is larger than 25 MB.', 413)

  const fileName = sanitizeFileName(input.fileName)
  const extension = extensionOf(fileName)
  const claimedRaw = input.claimedMime.split(';')[0].trim().toLowerCase()
  const claimed = MIME_ALIASES[claimedRaw] ?? claimedRaw

  if (
    REFUSED_EXTENSIONS.has(extension) ||
    REFUSED_MIMES.has(claimed) ||
    claimed.endsWith('+xml') ||
    looksLikeDocument(input.bytes)
  ) {
    throw new AttachmentRejectedError(
      'SVG, HTML and XML files cannot be attached.',
    )
  }

  const detected = detectImageMime(input.bytes)
  const claimedImage = claimed.startsWith('image/')
    ? claimed
    : (EXTENSION_IMAGE[extension] ?? null)

  // An image type the browser cannot show inline (HEIC from a phone, BMP, TIFF) is stored as an
  // inert download. Only a type that would render inline has to be proven by its bytes.
  if (claimedImage !== null && isInlineImageMime(claimedImage)) {
    if (detected === null || detected !== claimedImage) {
      throw new AttachmentRejectedError(
        'The file contents do not match its image type.',
      )
    }
  }
  if (detected !== null) return { kind: 'image', mimeType: detected, fileName }
  return { kind: 'file', mimeType: FILE_FALLBACK_MIME, fileName }
}
