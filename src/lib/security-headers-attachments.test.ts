// The attachment upload is allowed a body as large as its 25 MB file limit.
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_BODY_BYTES,
  bodyLimitForPath,
  checkBodyLimit,
} from './security-headers'

describe('bodyLimitForPath: issue attachments', () => {
  it('24 MB attachment on the production server is read, 30 MB is not', () => {
    const limit = bodyLimitForPath(
      '/api/issue-attachments',
      DEFAULT_MAX_BODY_BYTES,
    )
    const verdict = (bytes: number) =>
      checkBodyLimit('POST', { 'content-length': String(bytes) }, limit)
    expect(verdict(24 * 1024 * 1024)).toBe('ok')
    expect(verdict(30 * 1024 * 1024)).toBe('too-large')
  })

  it('leaves every other path on the default cap', () => {
    expect(bodyLimitForPath('/api/issue-boards', DEFAULT_MAX_BODY_BYTES)).toBe(
      DEFAULT_MAX_BODY_BYTES,
    )
  })
})
