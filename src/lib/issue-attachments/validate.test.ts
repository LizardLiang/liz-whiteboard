// src/lib/issue-attachments/validate.test.ts
import { describe, expect, it } from 'vitest'
import {
  AttachmentRejectedError,
  MAX_ATTACHMENT_BYTES,
  classifyAttachment,
  sanitizeFileName,
} from './validate'

const text = (s: string) => new TextEncoder().encode(s)
const pad = (head: Array<number>) =>
  Uint8Array.from([...head, ...new Array(32).fill(0)])

const PNG = pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG = pad([0xff, 0xd8, 0xff, 0xe0])
const GIF = pad([...text('GIF89a')])
const WEBP = pad([...text('RIFF'), 0, 0, 0, 0, ...text('WEBP')])
const AVIF = pad([0, 0, 0, 0x1c, ...text('ftypavif')])

function rejected(fn: () => unknown): AttachmentRejectedError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(AttachmentRejectedError)
    return error as AttachmentRejectedError
  }
  throw new Error('expected the upload to be rejected')
}

describe('Active content is refused', () => {
  it.each([
    ['logo.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ['page.html', 'text/html', '<html><script>alert(1)</script></html>'],
    ['page.xhtml', 'application/xhtml+xml', '<html/>'],
    ['data.xml', 'text/xml', '<?xml version="1.0"?><a/>'],
  ])('refuses %s by name and type', (fileName, claimedMime, body) => {
    expect(
      rejected(() =>
        classifyAttachment({ fileName, claimedMime, bytes: text(body) }),
      ).status,
    ).toBe(415)
  })

  it('refuses an SVG renamed to .png and sent as an image', () => {
    rejected(() =>
      classifyAttachment({
        fileName: 'cute.png',
        claimedMime: 'image/png',
        bytes: text('<svg onload="alert(1)"></svg>'),
      }),
    )
  })

  it('refuses HTML hidden under a harmless name and type', () => {
    rejected(() =>
      classifyAttachment({
        fileName: 'notes.txt',
        claimedMime: 'text/plain',
        bytes: text('﻿  \n<!DOCTYPE html><script>alert(1)</script>'),
      }),
    )
    rejected(() =>
      classifyAttachment({
        fileName: 'a.bin',
        claimedMime: '',
        bytes: text('  <?xml version="1.0"?><svg/>'),
      }),
    )
  })
})

describe('magic bytes', () => {
  it.each([
    ['a.png', 'image/png', PNG],
    ['a.jpg', 'image/jpeg', JPEG],
    ['a.gif', 'image/gif', GIF],
    ['a.webp', 'image/webp', WEBP],
    ['a.avif', 'image/avif', AVIF],
  ])('accepts a real %s as an inline image', (fileName, mime, bytes) => {
    const out = classifyAttachment({
      fileName,
      claimedMime: mime,
      bytes,
    })
    expect(out).toEqual({ kind: 'image', mimeType: mime, fileName })
  })

  it('refuses a file whose bytes do not match its claimed image type', () => {
    rejected(() =>
      classifyAttachment({
        fileName: 'a.png',
        claimedMime: 'image/png',
        bytes: JPEG,
      }),
    )
    rejected(() =>
      classifyAttachment({
        fileName: 'a.png',
        claimedMime: 'image/png',
        bytes: text('not an image at all'),
      }),
    )
    rejected(() =>
      classifyAttachment({
        fileName: 'a.gif',
        claimedMime: 'application/octet-stream',
        bytes: PNG,
      }),
    )
  })

  it('refuses an image type outside the allow list', () => {
    rejected(() =>
      classifyAttachment({
        fileName: 'a.bmp',
        claimedMime: 'image/bmp',
        bytes: text('BM......'),
      }),
    )
  })

  it('treats an image with no declared type as an image by its bytes', () => {
    expect(
      classifyAttachment({
        fileName: 'paste',
        claimedMime: '',
        bytes: PNG,
      }),
    ).toMatchObject({ kind: 'image', mimeType: 'image/png' })
  })
})

describe('Uploaded file has no execute permission (classification)', () => {
  it.each(['run.sh', 'tool.exe', 'setup.bat', 'x.ps1'])(
    'stores %s as an inert octet-stream file',
    (fileName) => {
      expect(
        classifyAttachment({
          fileName,
          claimedMime: 'application/x-sh',
          bytes: text('#!/bin/sh\necho hi\n'),
        }),
      ).toEqual({
        kind: 'file',
        mimeType: 'application/octet-stream',
        fileName,
      })
    },
  )
})

describe('limits', () => {
  it('refuses an empty file and one over 25 MB', () => {
    expect(
      rejected(() =>
        classifyAttachment({
          fileName: 'a',
          claimedMime: '',
          bytes: new Uint8Array(0),
        }),
      ).status,
    ).toBe(400)
    expect(
      rejected(() =>
        classifyAttachment({
          fileName: 'big.bin',
          claimedMime: '',
          bytes: new Uint8Array(MAX_ATTACHMENT_BYTES + 1),
        }),
      ).status,
    ).toBe(413)
  })

  it('keeps only the last path segment of a file name', () => {
    expect(sanitizeFileName('..\\..\\evil/../x.txt')).toBe('x.txt')
    expect(sanitizeFileName('a\u0000b\n.txt')).toBe('ab.txt')
    expect(sanitizeFileName('///')).toBe('attachment')
  })
})
