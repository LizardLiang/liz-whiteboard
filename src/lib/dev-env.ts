// src/lib/dev-env.ts
// The environment the Socket.IO dev server (server.dev.ts) sees, rebuilt for
// the Vite config. Bun does not pass .env.local to a child of `bun run`, so the
// `dev` script runs server.dev.ts under `dotenv -e .env.local`; Vite reads the
// same file here, so both processes agree on a value such as SOCKET_IO_DEV_PORT.
import { readFileSync } from 'node:fs'
import { parse } from 'dotenv'
import { expand } from 'dotenv-expand'

type EnvValues = Record<string, string | undefined>

/**
 * `file` layered under `shell` (a value in the shell wins, as it does for
 * dotenv-cli), with `${VAR}` references expanded across the result, as
 * dotenv-cli expands them. A file that cannot be read (a directory made by a
 * Docker bind mount of a missing file, a permission error) is skipped with a
 * warning: it must not stop `vite build` or `vite dev`. The warning starts
 * with `[tag]` (the caller's name). A `${...}` inside a shell value is not
 * expanded again, so a nested reference there is kept as written.
 */
export function readDevEnv(
  file: string,
  shell: EnvValues,
  io: {
    tag?: string
    warn?: (message: string) => void
  } = {},
): EnvValues {
  const tag = io.tag ?? 'dev-env'
  const warn = io.warn ?? ((message: string) => console.warn(message))
  let fromFile: Record<string, string> = {}
  try {
    fromFile = parse(readFileSync(file, 'utf8'))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') {
      warn(
        `[${tag}] WARNING: ${file} could not be read (${code ?? String(error)}); the shell environment is used alone.`,
      )
    }
  }
  const merged: Record<string, string> = { ...fromFile }
  for (const [key, value] of Object.entries(shell)) {
    if (value !== undefined) merged[key] = value
  }
  expand({ parsed: merged, processEnv: merged })
  return merged
}
