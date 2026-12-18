// src/routes/revoke.ts
// OAuth 2.0 Token Revocation endpoint — RFC 7009
//
// POST /revoke
// Content-Type: application/x-www-form-urlencoded
// Body: token=<refresh_token>&client_id=<id>
//
// Per RFC 7009 §2.2:
//   - The server MUST respond with HTTP 200 whether or not the token was found.
//     This prevents oracle attacks (leaking whether a token is valid).
//   - Unknown or already-expired tokens: silently return 200 {}.
//   - Valid token belonging to the given client: DELETE entire grant family.
//   - Any client may revoke its own token (static, DCR or CIMD); client_id is not
//     looked up, only matched against the token.

import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/revoke')({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let body: URLSearchParams
        try {
          const text = await request.text()
          body = new URLSearchParams(text)
        } catch {
          return new Response(
            JSON.stringify({
              error: 'invalid_request',
              error_description: 'Could not parse request body',
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          )
        }

        const token = body.get('token') ?? ''
        const clientId = body.get('client_id') ?? ''

        if (!token) {
          return new Response(
            JSON.stringify({
              error: 'invalid_request',
              error_description: 'token is required',
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          )
        }

        if (!clientId) {
          return new Response(
            JSON.stringify({
              error: 'invalid_request',
              error_description: 'client_id is required',
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          )
        }

        // No client lookup: a static, DCR or CIMD client all revoke by presenting a
        // token only they hold, and a CIMD document is never fetched here. The token
        // itself is checked (mac) and bound to client_id by revokeRefreshToken.
        // Attempt revocation — revokeRefreshToken returns false if not found or
        // client_id mismatch, but per RFC 7009 §2.2 we always return 200.
        const { revokeRefreshToken } = await import('@/lib/oauth/tokens')
        const revoked = revokeRefreshToken(token, clientId)

        if (revoked) {
          console.log(
            `[oauth/revoke] Revoked token family for client=${clientId}`,
          )
        }

        // RFC 7009 §2.2: always 200, empty JSON body.
        return new Response('{}', {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
          },
        })
      },
    },
  },
})
