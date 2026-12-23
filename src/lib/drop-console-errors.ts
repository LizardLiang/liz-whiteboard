// src/lib/drop-console-errors.ts
// The framework writes an error it did not expect with `console.error(error)`,
// also when the only thing wrong is what an anonymous caller sent. There is no
// option to turn that off, so those calls are dropped for the code that runs
// inside `dropConsoleErrors`. Only a call with the error alone can be dropped:
// the app's own lines start with a text.

import { AsyncLocalStorage } from 'node:async_hooks'
import { processShared } from '@/lib/process-shared'

type Drop = (error: unknown) => boolean

// server.prod.ts loads this module twice (bundle and source), so both the scope
// and the record of what is already wrapped belong to the process.
const scope = processShared(
  'droppedConsoleErrors',
  () => new AsyncLocalStorage<Drop>(),
)
const wrapped = processShared(
  'wrappedConsoleErrors',
  () => new WeakSet<typeof console.error>(),
)

function install(): void {
  if (wrapped.has(console.error)) return
  const write = console.error.bind(console)
  const filtered = (...args: Array<unknown>) => {
    if (args.length === 1 && scope.getStore()?.(args[0])) return
    write(...args)
  }
  wrapped.add(filtered)
  console.error = filtered
}

/** Run `run`; a `console.error(error)` made by it, for which `drop` is true, writes nothing. */
export function dropConsoleErrors<T>(drop: Drop, run: () => T): T {
  install()
  const outer = scope.getStore()
  // The outer rule first: what a surrounding scope drops silently stays silent.
  return scope.run((error) => (outer?.(error) ?? false) || drop(error), run)
}
