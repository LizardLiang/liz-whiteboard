// src/lib/process-shared.ts
// State that belongs to the process, not to one copy of a module.
//
// server.prod.ts loads some modules twice: through the built bundle
// (.output/server) that serves the pages and server functions, and from source
// through the collaboration sockets. Module-level state in such a module is
// silently two states. Anything documented as "per process" (a budget, a cap, a
// mutex, a registry) lives here instead, under a symbol every copy resolves to.
// Names are unique per state, and the shape behind a name is fixed: the first copy
// to run init decides it, so a changed shape needs a new name.

/** The one value for `name` in this process; `init` runs for the first copy only. */
export function processShared<T>(name: string, init: () => T): T {
  const key = Symbol.for(`liz.${name}`)
  const holder = globalThis as unknown as Record<symbol, T | undefined>
  return (holder[key] ??= init())
}
