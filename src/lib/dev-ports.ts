// src/lib/dev-ports.ts
// The port of the standalone Socket.IO dev server (server.dev.ts), which Vite
// proxies /socket.io/* to. One definition for both processes.

export const DEFAULT_SOCKET_IO_DEV_PORT = 3010

/** SOCKET_IO_DEV_PORT when it is a positive number, else 3010. */
export function socketIoDevPort(
  env: Record<string, string | undefined>,
): number {
  return Number(env.SOCKET_IO_DEV_PORT) || DEFAULT_SOCKET_IO_DEV_PORT
}
