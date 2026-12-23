// @vitest-environment node
// src/routes/api/token-expiry-during-body.test.ts
// A collab token that expires while its request body is still arriving acts no
// more: no route writes, or mints a render token, with it. The real handlers
// and the real token check run; the clock moves while the body is read.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SignJWT } from 'jose'
import { handleCanvasBoardRequest } from './canvas-boards'
import { handleIssueBoardRequest } from './issue-boards'
import { handleMcpLifecycleRequest } from './mcp-lifecycle'
import { handleTableReferenceRequest } from './table-references'
import { handleRenderTokenRequest } from './render-token'
import { _resetKeyPairForTests, getSigningKeyPair } from '@/lib/oauth/keys'
import { db } from '@/db'
import {
  makeCanvasBoard,
  makeProject,
  makeUser,
  makeWhiteboard,
  resetDb,
} from '@/test/db-helpers'
import { withSlowBody } from '@/test/slow-body'

vi.stubEnv('COLLAB_RESOURCE_URI', 'http://localhost:3010')
vi.stubEnv('OAUTH_ISSUER', 'http://localhost:3000')

_resetKeyPairForTests()

beforeEach(() => {
  resetDb()
})

afterEach(() => {
  vi.useRealTimers()
})

async function collabToken(sub: string): Promise<string> {
  const { kid, privateKey } = await getSigningKeyPair()
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({ sub, token_use: 'collab' })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer('http://localhost:3000')
    .setAudience('http://localhost:3010')
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + 120)
    .sign(privateKey)
}

const count = (table: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n

/** The request, its token expiring before the first body byte arrives. */
async function expiringRequest(
  path: string,
  userId: string,
  body: unknown,
): Promise<Request> {
  return withSlowBody(
    new Request(`http://localhost:3000${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await collabToken(userId)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
    () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(Date.now() + 60 * 60 * 1000)
    },
  )
}

function world() {
  const owner = makeUser()
  const project = makeProject({ ownerId: owner.id })
  return { owner, project }
}

describe('a collab token that expires while the body arrives', () => {
  it('/api/canvas-boards creates nothing', async () => {
    const { owner, project } = world()
    const res = await handleCanvasBoardRequest(
      await expiringRequest('/api/canvas-boards', owner.id, {
        op: 'create',
        name: 'Late',
        projectId: project.id,
      }),
    )
    expect(res.status).toBe(401)
    expect(count('CanvasBoard')).toBe(0)
  })

  it('/api/issue-boards creates nothing', async () => {
    const { owner, project } = world()
    const res = await handleIssueBoardRequest(
      await expiringRequest('/api/issue-boards', owner.id, {
        op: 'board_create',
        projectId: project.id,
        name: 'Late',
        key: 'LATE',
      }),
    )
    expect(res.status).toBe(401)
    expect(count('IssueBoard')).toBe(0)
  })

  it('/api/mcp-lifecycle creates nothing', async () => {
    const { owner } = world()
    const res = await handleMcpLifecycleRequest(
      await expiringRequest('/api/mcp-lifecycle', owner.id, {
        entity: 'project',
        op: 'create',
        name: 'Late',
      }),
    )
    expect(res.status).toBe(401)
    expect(count('Project')).toBe(1)
  })

  it('/api/table-references answers 401', async () => {
    const { owner, project } = world()
    const board = makeWhiteboard({ projectId: project.id })
    const res = await handleTableReferenceRequest(
      await expiringRequest('/api/table-references', owner.id, {
        op: 'list',
        whiteboardId: board.id,
      }),
    )
    expect(res.status).toBe(401)
  })

  it('/api/render-token mints nothing', async () => {
    const { owner, project } = world()
    const board = makeCanvasBoard({ projectId: project.id })
    const res = await handleRenderTokenRequest(
      await expiringRequest('/api/render-token', owner.id, {
        kind: 'canvas',
        boardId: board.id,
      }),
    )
    expect(res.status).toBe(401)
    expect(await res.json()).not.toHaveProperty('token')
  })
})
