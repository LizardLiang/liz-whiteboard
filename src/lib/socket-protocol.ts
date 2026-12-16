// src/lib/socket-protocol.ts
// Wire names the server and the browser must agree on. The Go client in
// liz-whiteboard-mcp (internal/socket/manager.go) mirrors them as constants.
// Server code and browser code both import this module; neither imports the
// other's helpers for them.

/** The handshake error the server sends when the session lookup fails. */
export const SERVER_ERROR_HANDSHAKE = 'SERVER_ERROR'
/** The handshake error that means the session is gone. */
export const UNAUTHORIZED_HANDSHAKE = 'UNAUTHORIZED'
/** The event the server sends before it cuts a socket over its own fault. */
export const SERVER_ERROR_EVENT = 'server_error'
/** The event the server sends before it cuts a socket whose session ended. */
export const SESSION_EXPIRED_EVENT = 'session_expired'
/** The event the server sends once the socket is admitted and its handlers exist. */
export const CONNECTED_EVENT = 'connected'
