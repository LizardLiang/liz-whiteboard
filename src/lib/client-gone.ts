// src/lib/client-gone.ts
// A caller that hangs up before the answer makes the framework write the abort
// to the log, one error dump per request. Anyone can do that, without limit, and
// there is nothing in it to act on.

import type { ServerResponse } from 'node:http'
import { dropConsoleErrors } from '@/lib/drop-console-errors'

/** The two shapes an abort takes: the request stream's error and the signal's. */
function isAbort(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const { name, message, code } = error as {
    name?: string
    message?: string
    code?: unknown
  }
  return (
    name === 'AbortError' || (code === 'ECONNRESET' && message === 'aborted')
  )
}

/** Handle one request; aborts are not logged once its caller has left. */
export function quietWhenCallerLeaves<T>(
  res: ServerResponse,
  handle: () => T,
): T {
  return dropConsoleErrors(
    (error) => res.destroyed && !res.writableFinished && isAbort(error),
    handle,
  )
}
