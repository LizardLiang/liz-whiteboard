// src/lib/oauth/pinned-fetch.ts
// A GET whose connection goes to addresses the caller already checked. The name
// is not looked up again, so a DNS answer that changes after the check cannot
// move the connection (src/lib/oauth/ssrf-guard.ts). The URL's host name stays
// the Host header, the TLS server name and the name the certificate is checked
// against. `node:http`/`node:https` behave the same under Node and Bun.

import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import type { LookupFunction } from 'node:net'

export interface PinnedAddress {
  address: string
  family: number
}

export interface PinnedFetchInit {
  /** Ends the request and the body read. */
  signal: AbortSignal
  headers: Record<string, string>
}

function lookupOf(addresses: Array<PinnedAddress>): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) callback(null, addresses)
    else callback(null, addresses[0].address, addresses[0].family)
  }
}

/**
 * GET `url`, connecting only to `addresses`; an empty list resolves the name as
 * usual (the CIMD_TEST_ORIGINS exemption). Redirects are returned as they are.
 * The body of a response other than 2xx is discarded.
 */
export function pinnedFetch(
  url: string,
  addresses: Array<PinnedAddress>,
  { signal, headers }: PinnedFetchInit,
): Promise<Response> {
  const target = new URL(url)
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const req = send(
      target,
      {
        // A connection of its own: a pooled one could lead somewhere else.
        agent: false,
        signal,
        headers: { ...headers, 'Accept-Encoding': 'identity' },
        ...(addresses.length > 0 ? { lookup: lookupOf(addresses) } : {}),
      },
      (res) => {
        try {
          const status = res.statusCode ?? 0
          if (status >= 200 && status < 300 && status !== 204) {
            const body = Readable.toWeb(res) as ReadableStream<Uint8Array>
            resolve(new Response(body, { status }))
          } else {
            res.destroy()
            resolve(new Response(null, { status }))
          }
        } catch (error) {
          res.destroy()
          reject(error)
        }
      },
    )
    req.on('error', reject)
    req.end()
  })
}
