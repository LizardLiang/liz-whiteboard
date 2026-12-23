// @vitest-environment node
// Every MCP user's requests reach the app from the one address of the MCP
// server. One person's requests must not use up another person's allowance, and
// failed credentials must not block the ones that are right.

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Route as CollabTokenRoute } from './collab-token'
import { handleRenderTokenRequest } from './render-token'
import {
  authenticateCollabRequest,
  createRouteRateLimits,
} from '@/lib/api-route-helpers'
import { _resetKeyPairForTests } from '@/lib/oauth/keys'
import {
  makeCanvasBoard,
  makeProject,
  makeUser,
  resetDb,
} from '@/test/db-helpers'

const SECRET = 'super-secret-test-key-32chars!!!'
vi.stubEnv('MCP_CLIENT_ID', 'mcp-server')
vi.stubEnv('MCP_CLIENT_SECRET', SECRET)

let busy: string
let quiet: string

beforeAll(() => {
  _resetKeyPairForTests()
})

beforeEach(() => {
  resetDb()
  busy = makeUser().id
  quiet = makeUser().id
})

function post(address: string, body: string): Promise<Response> {
  const { handlers } = (
    CollabTokenRoute.options as unknown as {
      server: {
        handlers: { POST: (ctx: { request: Request }) => Promise<Response> }
      }
    }
  ).server
  return handlers.POST({
    request: new Request('http://localhost:3000/api/collab-token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-liz-peer-ip': address,
      },
      body,
    }),
  })
}

function mint(
  address: string,
  userId: string,
  secret: string = SECRET,
): Promise<Response> {
  return post(
    address,
    JSON.stringify({
      client_id: 'mcp-server',
      client_secret: secret,
      user_id: userId,
    }),
  )
}

async function collabFor(address: string, userId: string): Promise<string> {
  const res = await mint(address, userId)
  expect(res.status).toBe(200)
  return ((await res.json()) as { token: string }).token
}

describe('/api/collab-token behind one address', () => {
  it('one user over the limit does not affect another', async () => {
    const address = '10.1.0.1'
    const statuses: Array<number> = []
    for (let i = 0; i < 70; i++) {
      statuses.push((await mint(address, busy)).status)
    }

    expect(statuses.slice(0, 60)).toEqual(Array(60).fill(200))
    expect(statuses.slice(60)).toEqual(Array(10).fill(429))
    expect((await mint(address, quiet)).status).toBe(200)
  })

  it('failed secrets are limited, and never block the right secret', async () => {
    const address = '10.1.0.2'
    const statuses: Array<number> = []
    for (let i = 0; i < 40; i++) {
      statuses.push((await mint(address, busy, 'wrong')).status)
    }

    expect(statuses.slice(0, 15)).toEqual(Array(15).fill(401))
    expect(statuses.slice(15)).toEqual(Array(25).fill(429))
    expect((await mint(address, quiet)).status).toBe(200)
  })

  // R6-2: a JSON body that is not an object made the handler throw, which the
  // framework answers 500 and logs, for anyone, without limit.
  it.each(['null', '5', '"x"', 'true', '[]'])(
    'answers 400 to the JSON body %s',
    async (body) => {
      const res = await post('10.1.0.4', body)

      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ error: 'invalid_request' })
    },
  )

  it('refuses an oversized body before reading the secret', async () => {
    const res = await mint('10.1.0.3', 'x'.repeat(70 * 1024))

    expect(res.status).toBe(413)
  })
})

describe('the collab-token routes behind one address', () => {
  const call = async (
    limits: ReturnType<typeof createRouteRateLimits>,
    token: string,
  ): Promise<number> => {
    const result = await authenticateCollabRequest(
      new Request('http://localhost:3000/api/x', {
        headers: {
          Authorization: `Bearer ${token}`,
          'x-liz-peer-ip': '10.2.0.1',
        },
      }),
      limits,
    )
    return 'response' in result ? result.response.status : 200
  }

  it('one user sending past every limit does not affect another', async () => {
    const limits = createRouteRateLimits()
    const mine = await collabFor('10.2.0.9', busy)
    const theirs = await collabFor('10.2.0.9', quiet)

    for (let i = 0; i < 700; i++) await call(limits, mine)

    expect(await call(limits, mine)).toBe(429)
    expect(await call(limits, theirs)).toBe(200)
  })

  it('refused tokens are limited, and never block a valid one', async () => {
    const limits = createRouteRateLimits()
    const theirs = await collabFor('10.2.0.9', quiet)

    for (let i = 0; i < 600; i++) {
      expect(await call(limits, 'junk')).toBe(401)
    }

    expect(await call(limits, 'junk')).toBe(429)
    expect(await call(limits, theirs)).toBe(200)
  })

  it('render-token: the same for one busy user and for junk', async () => {
    const project = makeProject({ ownerId: quiet }).id
    const boardId = makeCanvasBoard({ projectId: project }).id
    const render = (token: string) =>
      handleRenderTokenRequest(
        new Request('http://localhost:3000/api/render-token', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'x-liz-peer-ip': '10.3.0.1',
          },
          body: JSON.stringify({ kind: 'canvas', boardId }),
        }),
      )
    const mine = await collabFor('10.3.0.9', busy)
    const theirs = await collabFor('10.3.0.9', quiet)

    for (let i = 0; i < 700; i++) await render(mine)
    expect((await render(theirs)).status).toBe(200)

    for (let i = 0; i < 700; i++) await render('junk')
    expect((await render('junk')).status).toBe(429)
    expect((await render(theirs)).status).toBe(200)
  })
})
