// @vitest-environment node
// appendSetCookies against the real TanStack Start request context: the values
// must reach the response the runtime sends.

import { describe, expect, it } from 'vitest'
import {
  createServerEntry,
  getResponseHeaders,
} from '@tanstack/react-start/server'
import { appendSetCookies } from './cookies'
import type { SetCookieValue } from './cookies'

describe('appendSetCookies', () => {
  it('puts every cookie on the response of the running request', async () => {
    let sent: Array<string> = []
    const entry = createServerEntry({
      fetch: async () => {
        await appendSetCookies([
          'session_token=; Path=/; Max-Age=0' as SetCookieValue,
        ])
        await appendSetCookies([
          '__Host-session_token=abc; Path=/; Secure' as SetCookieValue,
        ])
        sent = getResponseHeaders().getSetCookie()
        return new Response('ok')
      },
    })

    await entry.fetch(new Request('http://localhost/'))

    expect(sent).toEqual([
      'session_token=; Path=/; Max-Age=0',
      '__Host-session_token=abc; Path=/; Secure',
    ])
  })
})
