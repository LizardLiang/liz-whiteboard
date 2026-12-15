// src/components/issues/editor/__tests__/uploads.test.ts
// The paste/drop hook's pure parts: the placeholder and embed markdown, and
// how files are read off a clipboard or drag payload. The placeholder range
// tracking and the DOM handlers need a laid-out editor; the e2e covers them
// once phase 5 supplies an upload function.

import { describe, expect, it } from 'vitest'
import {
  PLACEHOLDER_PREFIX,
  embedMarkdown,
  escapeLinkText,
  filesFrom,
  uploadPlaceholder,
} from '../uploads'

describe('upload markdown', () => {
  it('escapes brackets and backslashes in file names', () => {
    expect(escapeLinkText('a[1]\\b.png')).toBe('a\\[1\\]\\\\b.png')
  })

  it('writes a placeholder that cannot be mistaken for a real image', () => {
    const placeholder = uploadPlaceholder('shot.png')
    expect(placeholder.startsWith(PLACEHOLDER_PREFIX)).toBe(true)
    expect(placeholder).toBe('![uploading shot.png...]()')
  })

  it('embeds an image inline and a file as a link', () => {
    expect(
      embedMarkdown({ fileName: 'a.png', url: '/x/1', kind: 'image' }),
    ).toBe('![a.png](/x/1)')
    expect(
      embedMarkdown({ fileName: 'a.zip', url: '/x/2', kind: 'file' }),
    ).toBe('[a.zip](/x/2)')
  })
})

describe('filesFrom', () => {
  it('returns nothing for a missing payload or a text-only paste', () => {
    expect(filesFrom(null)).toEqual([])
    const text = { files: [], items: [{ kind: 'string' }] }
    expect(filesFrom(text as unknown as DataTransfer)).toEqual([])
  })

  it('reads files first and falls back to file items', () => {
    const file = new File(['x'], 'a.png', { type: 'image/png' })
    expect(
      filesFrom({ files: [file], items: [] } as unknown as DataTransfer),
    ).toEqual([file])
    const viaItems = {
      files: [],
      items: [{ kind: 'file', getAsFile: () => file }],
    }
    expect(filesFrom(viaItems as unknown as DataTransfer)).toEqual([file])
  })
})
