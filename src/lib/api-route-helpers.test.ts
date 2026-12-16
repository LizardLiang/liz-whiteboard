// @vitest-environment node
// src/lib/api-route-helpers.test.ts
import { describe, expect, it } from 'vitest'
import {
  MAX_JSON_BODY_BYTES,
  RequestBodyAbortedError,
  forbiddenResponse,
  readBodyWithLimit,
  readJsonBody,
} from './api-route-helpers'

function streamed(chunks: number, chunkBytes: number, headers = {}) {
  let pulled = 0
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled >= chunks) {
          controller.close()
          return
        }
        pulled++
        controller.enqueue(new Uint8Array(chunkBytes).fill(0x20))
      },
    },
    { highWaterMark: 0 },
  )
  const request = new Request('http://localhost/x', {
    method: 'POST',
    body,
    headers: { 'content-type': 'application/json', ...headers },
    duplex: 'half',
  } as RequestInit)
  return { request, pulled: () => pulled }
}

describe('readJsonBody', () => {
  it('parses a small JSON body', async () => {
    const result = await readJsonBody(
      new Request('http://localhost/x', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ a: 1 }),
      }),
    )
    expect(result).toEqual({ body: { a: 1 } })
  })

  it('refuses a declared body over 256 KB with 413, reading nothing', async () => {
    const { request, pulled } = streamed(2, 1024, {
      'content-length': String(MAX_JSON_BODY_BYTES + 1),
    })
    const result = await readJsonBody(request)
    expect('response' in result && result.response.status).toBe(413)
    expect(pulled()).toBe(0)
  })

  it('stops reading a chunked body with no Content-Length once it passes 256 KB', async () => {
    const { request, pulled } = streamed(1000, 64 * 1024)
    const result = await readJsonBody(request)
    expect('response' in result && result.response.status).toBe(413)
    // 256 KB is 4 chunks of 64 KB; the fifth crosses the line.
    expect(pulled()).toBeLessThanOrEqual(6)
  })

  it('refuses a body that understates its Content-Length', async () => {
    const { request, pulled } = streamed(1000, 64 * 1024, {
      'content-length': '5',
    })
    const result = await readJsonBody(request)
    expect('response' in result && result.response.status).toBe(413)
    expect(pulled()).toBeLessThanOrEqual(6)
  })

  it('answers 400 for a body that is not JSON and for a wrong content type', async () => {
    const bad = await readJsonBody(
      new Request('http://localhost/x', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{nope',
      }),
    )
    expect('response' in bad && bad.response.status).toBe(400)
    const wrong = await readJsonBody(
      new Request('http://localhost/x', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: '{}',
      }),
    )
    expect('response' in wrong && wrong.response.status).toBe(400)
  })
})

describe('readBodyWithLimit', () => {
  it('returns an empty body for a request without one', async () => {
    const out = await readBodyWithLimit(new Request('http://localhost/x'), 10)
    expect(out?.byteLength).toBe(0)
  })
})

describe('forbiddenResponse', () => {
  it('is one 403 for a missing row and a refused one', async () => {
    const res = forbiddenResponse()
    expect(res.status).toBe(403)
    expect(((await res.json()) as { error: string }).error).toBe('FORBIDDEN')
  })
})

describe('a client that drops the connection mid-body (S-8)', () => {
  const dropped = () =>
    new Request('http://localhost/x', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"a":'))
          controller.error(new Error('aborted'))
        },
      }),
      headers: { 'content-type': 'application/json' },
      duplex: 'half',
    } as RequestInit)

  it('readJsonBody answers 400, not a thrown error', async () => {
    const result = await readJsonBody(dropped())
    expect('response' in result && result.response.status).toBe(400)
  })

  it('readBodyWithLimit throws RequestBodyAbortedError', async () => {
    await expect(readBodyWithLimit(dropped(), 1000)).rejects.toBeInstanceOf(
      RequestBodyAbortedError,
    )
  })
})
