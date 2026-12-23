// @vitest-environment node
// src/lib/client-gone.test.ts
// R6-2: a caller that hangs up writes nothing; everything else still does.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { quietWhenCallerLeaves } from './client-gone'
import type { ServerResponse } from 'node:http'

const response = (destroyed: boolean, writableFinished = false) =>
  ({ destroyed, writableFinished }) as ServerResponse

const reset = Object.assign(new Error('aborted'), { code: 'ECONNRESET' })
const aborted = new DOMException('The connection was closed.', 'AbortError')

function logged(res: ServerResponse, error: unknown): number {
  const errors = vi.fn()
  vi.spyOn(console, 'error').mockImplementation(errors)
  quietWhenCallerLeaves(res, () => console.error(error))
  return errors.mock.calls.length
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('quietWhenCallerLeaves', () => {
  it('drops both shapes of abort once the caller has left', () => {
    expect(logged(response(true), reset)).toBe(0)
    expect(logged(response(true), aborted)).toBe(0)
  })

  it('keeps an abort while the caller is there, or after it was answered', () => {
    expect(logged(response(false), aborted)).toBe(1)
    expect(logged(response(true, true), aborted)).toBe(1)
  })

  it('keeps any other error of a caller that left', () => {
    expect(logged(response(true), new Error('database is locked'))).toBe(1)
    expect(
      logged(response(true), new DOMException('slow', 'TimeoutError')),
    ).toBe(1)
  })
})
