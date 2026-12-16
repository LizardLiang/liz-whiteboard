// src/lib/dev-ports.ts
// The port of the standalone Socket.IO dev server (server.dev.ts), which Vite
// proxies /socket.io/* to. One definition for both processes.

export const DEFAULT_SOCKET_IO_DEV_PORT = 3010

/** SOCKET_IO_DEV_PORT when it is an integer from 1 to 65535, else 3010. */
export function socketIoDevPort(
  env: Record<string, string | undefined>,
): number {
  const port = Number(env.SOCKET_IO_DEV_PORT)
  return Number.isInteger(port) && port >= 1 && port <= 65535
    ? port
    : DEFAULT_SOCKET_IO_DEV_PORT
}
