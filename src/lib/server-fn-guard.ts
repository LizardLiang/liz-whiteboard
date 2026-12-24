// src/lib/server-fn-guard.ts
// A server-function call whose request cannot be read (an unknown function id,
// a payload that does not decode) fails inside the framework, which answers 500
// and writes the whole error to the log. Anyone can send such a request, signed
// in or not, so it is answered 400 here and the log gets at most one short line
// per window. A fault of the server before the function starts (a file of the
// build is gone) keeps its 500 and its log line: only the errors that
// `isUnreadableRequest` knows count as the caller's. src/start.ts wires this
// around every server-function request.

import { AsyncLocalStorage } from 'node:async_hooks'
import { warnUnreadableServerFn } from '@/lib/auth/origin-guard'
import { dropConsoleErrors } from '@/lib/drop-console-errors'
import { processShared } from '@/lib/process-shared'

interface Call {
  /** The request was read and the function's middleware chain has started. */
  decoded: boolean
  /** The call is over: work it left behind logs as usual. */
  done: boolean
  /** The framework failed on what the caller sent. */
  unreadable: boolean
}

const calls = processShared(
  'serverFnCalls',
  () => new AsyncLocalStorage<Call>(),
)

/** Called by the global function middleware: from here on errors are the app's own. */
export function markServerFnDecoded(): void {
  const call = calls.getStore()
  if (call) call.decoded = true
}

/** What the framework and the runtimes (Bun, Node) raise for a request that does not decode. */
const UNREADABLE = [
  /^Server function info not found for /, // an unknown id, production build
  /^Invalid server function ID/, // the same in development
  /^Payload too large$/,
  /^Invariant failed/, // a GET request with form data
  /\bJSON\b/, // JSON.parse and request.json()
  /form ?data/i, // request.formData()
  /^Seroval Error/, // JSON that is not a payload
  /(evaluating '\w+\.f'|of null \(reading 'f'\))/, // the payload `null`
]

function isUnreadableRequest(error: unknown): boolean {
  return (
    error instanceof Error &&
    !('code' in error) && // a file or module that cannot be read
    (error.name.startsWith('Seroval') ||
      UNREADABLE.some((known) => known.test(error.message)))
  )
}

/** The framework answers a thrown error with its `status`, in the form the page's call rejects with. */
function unreadable(): Error {
  return Object.assign(new Error('The request could not be read'), {
    status: 400,
  })
}

/**
 * Run a server-function request. `next` is the rest of the request pipeline; its
 * result carries the response.
 */
export async function guardServerFnRequest<T extends { response: Response }>(
  signal: AbortSignal,
  next: () => PromiseLike<T>,
): Promise<T> {
  const call: Call = { decoded: false, done: false, unreadable: false }
  /** Whether `error` is the caller's; logs it once per window. */
  const refused = (error: unknown) => {
    if (call.decoded || call.done || !isUnreadableRequest(error)) return false
    call.unreadable = true
    warnUnreadableServerFn(error)
    return true
  }
  return calls.run(call, () =>
    dropConsoleErrors(refused, async () => {
      try {
        const result = await next()
        if (call.unreadable && result.response.status >= 500) throw unreadable()
        return result
      } catch (error) {
        throw !signal.aborted && refused(error) ? unreadable() : error
      } finally {
        call.done = true
      }
    }),
  )
}
