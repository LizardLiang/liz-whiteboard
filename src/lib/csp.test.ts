// @vitest-environment node
import { createServer } from 'node:http'
import { afterAll, describe, expect, it } from 'vitest'
import { APP_IMG_CSP, ensureDefaultCsp } from './csp'
import type { AddressInfo } from 'node:net'

const ATTACHMENT = "sandbox; default-src 'none'"

const server = createServer((req, res) => {
  ensureDefaultCsp(res)
  const url = new URL(req.url ?? '/', 'http://x')
  switch (url.pathname) {
    case '/redirect':
      res.writeHead(307, { Location: '/login' })
      break
    case '/401':
      res.statusCode = 401
      break
    case '/500':
      res.writeHead(500, 'boom')
      break
    case '/own':
      res.writeHead(200, { 'content-security-policy': ATTACHMENT })
      break
    case '/own-list':
      res.writeHead(200, ['Content-Security-Policy', ATTACHMENT])
      break
    case '/own-set':
      res.setHeader('Content-Security-Policy', ATTACHMENT)
      res.writeHead(200)
      break
    default:
      res.writeHead(200)
  }
  res.end('x')
})
const ready = new Promise<string>((resolve) =>
  server.listen(0, '127.0.0.1', () =>
    resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
  ),
)
afterAll(() => {
  server.close()
})

async function csp(path: string): Promise<[number, string | null]> {
  const res = await fetch(`${await ready}${path}`, { redirect: 'manual' })
  return [res.status, res.headers.get('content-security-policy')]
}

describe('ensureDefaultCsp (S-4)', () => {
  it.each([
    ['/', 200],
    ['/redirect', 307],
    ['/401', 401],
    ['/500', 500],
  ])('puts the site policy on %s (%i)', async (path, status) => {
    expect(await csp(path)).toEqual([status, APP_IMG_CSP])
  })

  it('leaves a policy the handler chose alone', async () => {
    expect(await csp('/own')).toEqual([200, ATTACHMENT])
    expect(await csp('/own-list')).toEqual([200, ATTACHMENT])
    expect(await csp('/own-set')).toEqual([200, ATTACHMENT])
  })
})
