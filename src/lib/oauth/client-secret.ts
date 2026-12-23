// src/lib/oauth/client-secret.ts
// The secret the app shares with the MCP server is all that stands between a
// guesser and a collaboration token for any user, so a short one is refused when
// the server starts. No imports: the Vite config loads this file too.

/** The fewest characters MCP_CLIENT_SECRET may have. The MCP server checks the same. */
export const MIN_MCP_CLIENT_SECRET_LENGTH = 32

/**
 * Why the configured secret cannot be used, or null. Unset or empty is no
 * problem: /api/collab-token then answers nobody. The message never holds the
 * secret.
 */
export function mcpClientSecretProblem(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const secret = env.MCP_CLIENT_SECRET ?? ''
  // Characters, not UTF-16 units, as the MCP server counts them.
  const length = [...secret].length
  if (length === 0 || length >= MIN_MCP_CLIENT_SECRET_LENGTH) return null
  return (
    `MCP_CLIENT_SECRET is shorter than ${MIN_MCP_CLIENT_SECRET_LENGTH} characters. ` +
    'Make one with "openssl rand -hex 32" and set the same value on this app and on the MCP server.'
  )
}

/** For the development processes: stop with the message the production server gives. */
export function assertMcpClientSecretOrExit(
  tag: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const problem = mcpClientSecretProblem(env)
  if (problem === null) return
  console.error(`[${tag}] cannot start: ${problem}`)
  process.exit(1)
}
