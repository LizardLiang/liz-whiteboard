// @vitest-environment node
// src/lib/oauth/pinned-fetch.test.ts
// A CIMD document is fetched from the address that was checked. Real sockets on
// loopback; the names end in `.invalid`, which no resolver answers.

import { createServer } from 'node:http'
import { createServer as createTlsServer } from 'node:tls'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveCimdClient } from './cimd'
import { pinnedFetch } from './pinned-fetch'
import type { AddressInfo, Server } from 'node:net'
import type * as SsrfGuard from './ssrf-guard'

const lookupMock = vi.fn()
vi.mock('node:dns/promises', () => ({
  lookup: (...args: Array<unknown>) => lookupMock(...args),
}))
vi.mock('./ssrf-guard', async (importActual) => {
  const actual = await importActual<typeof SsrfGuard>()
  return { ...actual, checkPublicHost: vi.fn(actual.checkPublicHost) }
})

const servers: Array<Server> = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

async function listen(server: Server, host = '127.0.0.1'): Promise<number> {
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, host, done))
  return (server.address() as AddressInfo).port
}

const V4 = [{ address: '127.0.0.1', family: 4 }]
const get = (url: string, addresses = V4, ms = 2000) =>
  pinnedFetch(url, addresses, {
    signal: AbortSignal.timeout(ms),
    headers: { Accept: 'application/json' },
  })

describe('pinnedFetch', () => {
  it('connects to the given address and keeps the name as Host', async () => {
    let host: string | undefined
    const port = await listen(
      createServer((req, res) => {
        host = req.headers.host
        res.end('{"ok":true}')
      }),
    )

    const res = await get(`http://pinned.invalid:${port}/doc`)

    expect(await res.json()).toEqual({ ok: true })
    expect(host).toBe(`pinned.invalid:${port}`)
  })

  it('connects to a given IPv6 address', async () => {
    const port = await listen(
      createServer((_req, res) => res.end('six')),
      '::1',
    )

    const res = await get(`http://pinned.invalid:${port}/`, [
      { address: '::1', family: 6 },
    ])

    expect(await res.text()).toBe('six')
  })

  it('asks TLS for the name in the URL, not the address', async () => {
    let serverName: string | undefined
    const port = await listen(
      createTlsServer({
        SNICallback: (name, done) => {
          serverName = name
          done(new Error('no certificate'))
        },
      }).on('tlsClientError', () => {}),
    )

    await expect(get(`https://pinned.invalid:${port}/`)).rejects.toThrow()

    expect(serverName).toBe('pinned.invalid')
  })

  it('returns a redirect without following it', async () => {
    let hits = 0
    const port = await listen(
      createServer((_req, res) => {
        hits++
        res.writeHead(302, { Location: '/elsewhere' }).end()
      }),
    )

    const res = await get(`http://pinned.invalid:${port}/`)

    expect(res.status).toBe(302)
    expect(hits).toBe(1)
  })

  it('ends a body that stalls when the signal fires', async () => {
    const port = await listen(
      createServer((_req, res) => {
        res.writeHead(200)
        res.write('{"a":')
      }),
    )

    const res = await get(`http://pinned.invalid:${port}/`, V4, 300)

    await expect(res.text()).rejects.toThrow()
  })
})

describe('a CIMD fetch and a DNS answer that changes', () => {
  it('connects to the address that passed the check, never a later one', async () => {
    let privateHits = 0
    const port = await listen(
      createServer().on('connection', (socket) => {
        privateHits++
        socket.destroy()
      }),
    )
    const { checkPublicHost } = await import('./ssrf-guard')
    // The check answers with a documentation address nobody listens on; the
    // name itself (`localhost`) would lead to the private listener.
    lookupMock.mockResolvedValue([{ address: '192.0.2.1', family: 4 }])
    vi.mocked(checkPublicHost).mockImplementationOnce(async (_host, origin) => {
      const actual =
        await vi.importActual<typeof SsrfGuard>('./ssrf-guard')
      return actual.checkPublicHost('public.example', origin)
    })

    const client = await resolveCimdClient(
      `https://localhost:${port}/client.json`,
    )

    expect(client).toBeNull()
    expect(privateHits).toBe(0)
  }, 10_000)
})
