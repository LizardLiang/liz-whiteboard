// src/lib/server-fn-guard.ts
// A server-function call whose request cannot be read (an unknown function id,
// a payload that does not decode) fails inside the framework, which answers 500
// and writes the whole error to the log. Anyone can send such a request, signed
// in or not, so it is answered 400 here and the log gets at most one short line
// per window. src/start.ts wires this around every server-function request.

import { AsyncLocalStorage } from 'node:async_hooks'
import { warnUnreadableServerFn } from '@/lib/auth/origin-guard'
import { dropConsoleErrors } from '@/lib/drop-console-errors'
import { processShared } from '@/lib/process-shared'

interface Call {
  /** The request was read and the function's middleware chain has started. */
  decoded: boolean
  /** The call is over: work it left behind logs as usual. */
  done: boolean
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

function unreadable(): Response {
  return Response.json(
    { error: 'invalid_request', message: 'The request could not be read' },
    { status: 400, headers: { 'Cache-Control': 'no-store' } },
  )
}

/**
 * Run a server-function request. `next` is the rest of the request pipeline; its
 * result carries the response.
 */
export async function guardServerFnRequest<T extends { response: Response }>(
  signal: AbortSignal,
  next: () => PromiseLike<T>,
): Promise<T | Response> {
  const call: Call = { decoded: false, done: false }
  const unread = () => !call.decoded && !call.done
  return calls.run(call, () =>
    dropConsoleErrors(
      (error) => {
        if (!unread()) return false
        warnUnreadableServerFn(error)
        return true
      },
      async () => {
        try {
          const result = await next()
          return unread() && result.response.status >= 500
            ? unreadable()
            : result
        } catch (error) {
          // A client that left, and a Response thrown on purpose, are not ours.
          if (call.decoded || signal.aborted || error instanceof Response) {
            throw error
          }
          warnUnreadableServerFn(error)
          return unreadable()
        } finally {
          call.done = true
        }
      },
    ),
  )
}
