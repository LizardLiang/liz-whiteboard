// @vitest-environment node
// src/lib/server-fn-guard.test.ts
// R6-2: a server-function request the framework cannot read is answered 400,
// without the error dump the framework writes, and nothing else changes.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { guardServerFnRequest, markServerFnDecoded } from './server-fn-guard'
import { resetRefusalLog } from '@/lib/auth/origin-guard'
import { dropConsoleErrors } from '@/lib/drop-console-errors'

const signal = new AbortController().signal
/** What the page's call rejects with: an error with a message, answered 400. */
const UNREADABLE = { message: 'The request could not be read', status: 400 }
let errors: ReturnType<typeof vi.fn<(...args: Array<unknown>) => void>>
let warn: ReturnType<typeof vi.fn<(...args: Array<unknown>) => void>>

beforeEach(() => {
  resetRefusalLog()
  errors = vi.fn<(...args: Array<unknown>) => void>()
  warn = vi.fn<(...args: Array<unknown>) => void>()
  vi.spyOn(console, 'error').mockImplementation(errors)
  vi.spyOn(console, 'warn').mockImplementation(warn)
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** What the framework does when it cannot decode a request. */
function frameworkFailure(error: Error): { response: Response } {
  console.error(error)
  return { response: new Response('{}', { status: 500 }) }
}

describe('guardServerFnRequest', () => {
  it('answers 400 and drops the dump when the request was not decoded', async () => {
    await expect(
      guardServerFnRequest(signal, () =>
        Promise.resolve(
          frameworkFailure(new SyntaxError('Unexpected end of JSON input')),
        ),
      ),
    ).rejects.toMatchObject(UNREADABLE)
    expect(errors).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('answers 400 when the framework throws before the function, as for an unknown id', async () => {
    await expect(
      guardServerFnRequest(signal, () =>
        Promise.reject(new Error('Server function info not found for nope')),
      ),
    ).rejects.toMatchObject(UNREADABLE)
    expect(errors).not.toHaveBeenCalled()
  })

  // The messages of Bun and Node for `{`, `null`, `5` and a broken form.
  it.each([
    new SyntaxError("JSON Parse error: Expected '}'"),
    new SyntaxError("Expected property name or '}' in JSON at position 1"),
    new TypeError("null is not an object (evaluating 'source.f')"),
    new TypeError("Cannot read properties of null (reading 'f')"),
    new Error('Seroval Error (step: 3)'),
    new TypeError('FormData parse error missing final boundary'),
    new TypeError("Can't decode form data from body because of MIME type"),
    new Error('Payload too large'),
    new Error('Invariant failed'),
  ])('counts "$message" as the caller\'s', async (error) => {
    await expect(
      guardServerFnRequest(signal, () =>
        Promise.resolve(frameworkFailure(error)),
      ),
    ).rejects.toMatchObject(UNREADABLE)
    expect(errors).not.toHaveBeenCalled()
  })

  // R7-2: a fault before the function starts is not the caller's.
  it.each([
    Object.assign(new Error("ENOENT: no such file 'formData-x.js'"), {
      code: 'ENOENT',
    }),
    new SyntaxError('Unexpected identifier in board.ts'),
    new Error('Server function module not resolved for abc'),
  ])(
    'leaves the server fault "$message" and its log as they are',
    async (error) => {
      const failed = await guardServerFnRequest(signal, () =>
        Promise.resolve(frameworkFailure(error)),
      )
      expect(failed.response.status).toBe(500)
      await expect(
        guardServerFnRequest(signal, () => Promise.reject(error)),
      ).rejects.toBe(error)

      expect(errors.mock.calls).toEqual([[error]])
      expect(warn).not.toHaveBeenCalled()
    },
  )

  it('leaves a failure after the function started as it is, log included', async () => {
    const failed = { response: new Response('{}', { status: 500 }) }

    const answer = await guardServerFnRequest(signal, () => {
      markServerFnDecoded()
      console.error(new Error('a bug'))
      return Promise.resolve(failed)
    })

    expect(answer).toBe(failed)
    expect(errors).toHaveBeenCalledTimes(1)
    await expect(
      guardServerFnRequest(signal, () => {
        markServerFnDecoded()
        return Promise.reject(new Error('a bug'))
      }),
    ).rejects.toThrow('a bug')
  })

  it("keeps the app's own lines, which start with a text", async () => {
    await guardServerFnRequest(signal, () => {
      console.error('[auth] something failed:', new Error('x'))
      return Promise.resolve({ response: new Response(null) })
    })

    expect(errors).toHaveBeenCalledTimes(1)
  })

  it('does not swallow what work left behind by the call logs later', async () => {
    let later: () => void = () => {}
    await guardServerFnRequest(signal, () => {
      const wait = new Promise<void>((resolve) => (later = resolve))
      void wait.then(() => console.error(new Error('from a timer')))
      return Promise.resolve({ response: new Response(null) })
    })

    later()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(errors).toHaveBeenCalledTimes(1)
  })

  it('passes on the abort of a caller that left', async () => {
    const gone = new AbortController()
    gone.abort()

    await expect(
      guardServerFnRequest(gone.signal, () =>
        Promise.reject(new Error('aborted')),
      ),
    ).rejects.toThrow('aborted')
  })
})

describe('dropConsoleErrors', () => {
  it('drops under an outer and an inner rule, and nothing outside', () => {
    dropConsoleErrors(
      (error) => error === 'outer',
      () =>
        dropConsoleErrors(
          (error) => error === 'inner',
          () => {
            console.error('outer')
            console.error('inner')
            console.error('other')
          },
        ),
    )
    console.error('outer')

    expect(errors.mock.calls).toEqual([['other'], ['outer']])
  })
})

// server.prod.ts holds two copies of the module, the source and the bundle, and
// every server-function request calls both.
describe('dropConsoleErrors in two copies of the module', () => {
  it('wraps console.error once, however often the copies take turns', async () => {
    vi.resetModules()
    const second = await import('./drop-console-errors')
    expect(second.dropConsoleErrors).not.toBe(dropConsoleErrors)
    const turn = () => {
      dropConsoleErrors(
        () => false,
        () => {},
      )
      second.dropConsoleErrors(
        () => false,
        () => {},
      )
    }
    turn()
    const wrapper = console.error

    for (let i = 0; i < 100; i++) turn()

    expect(console.error).toBe(wrapper)
  })
})
