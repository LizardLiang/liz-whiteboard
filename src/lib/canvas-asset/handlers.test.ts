// @vitest-environment node
// src/lib/canvas-asset/handlers.test.ts
// Upload and serve handlers against the real in-memory database: real
// sessions, real ProjectMember roles, real share links and render tokens.

import { beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  MAX_ASSET_BYTES,
  _resetUploadInFlightForTests,
  _resetUploadRateLimitForTests,
  handleCanvasAssetGet,
  handleCanvasAssetUpload,
  sniffImageMime,
} from './handlers'
import { upsertProjectMember } from '@/data/permission'
import { createCanvasBoardShareLink } from '@/data/canvas-board-share-link'
import { findCanvasAssetMeta, insertCanvasAsset } from '@/data/canvas-asset'
import { createUserSession } from '@/lib/auth/session'
import { generateOpaqueToken, hashOpaqueToken } from '@/lib/auth/opaque-token'
import { signRenderToken } from '@/lib/render/render-token'
import { _resetKeyPairForTests } from '@/lib/oauth/keys'
import { db, genId } from '@/db'
import {
  makeCanvasBoard,
  makeProject,
  makeUser,
  resetDb,
} from '@/test/db-helpers'

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7,
])
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 2])
const WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1,
])
const SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
)

async function cookieFor(userId: string): Promise<string> {
  const { token } = await createUserSession(userId, false)
  return `session_token=${token}`
}

function uploadRequest(opts: {
  boardId: string
  bytes: Uint8Array<ArrayBuffer>
  cookie?: string
  filename?: string
  clientType?: string
  origin?: string
  secFetchSite?: string
}): Request {
  const form = new FormData()
  form.set(
    'file',
    new Blob([opts.bytes], { type: opts.clientType ?? 'image/png' }),
    opts.filename ?? 'a.png',
  )
  const headers: Record<string, string> = {}
  if (opts.cookie) headers.cookie = opts.cookie
  if (opts.origin) headers.origin = opts.origin
  if (opts.secFetchSite) headers['sec-fetch-site'] = opts.secFetchSite
  return new Request(
    `http://localhost:3000/api/canvas-assets?boardId=${opts.boardId}`,
    { method: 'POST', headers, body: form },
  )
}

function getRequest(
  assetId: string,
  opts: { cookie?: string; query?: string } = {},
): Request {
  const headers: Record<string, string> = {}
  if (opts.cookie) headers.cookie = opts.cookie
  return new Request(
    `http://localhost:3000/api/canvas-assets/${assetId}${opts.query ?? ''}`,
    { headers },
  )
}

async function setup() {
  const owner = makeUser()
  const editor = makeUser()
  const viewer = makeUser()
  const stranger = makeUser()
  const project = makeProject({ ownerId: owner.id })
  await upsertProjectMember({
    projectId: project.id,
    userId: editor.id,
    role: 'EDITOR',
  })
  await upsertProjectMember({
    projectId: project.id,
    userId: viewer.id,
    role: 'VIEWER',
  })
  const boardA = makeCanvasBoard({ projectId: project.id, name: 'A' })
  const boardB = makeCanvasBoard({ projectId: project.id, name: 'B' })
  return { owner, editor, viewer, stranger, project, boardA, boardB }
}

beforeAll(() => {
  _resetKeyPairForTests()
})

beforeEach(() => {
  resetDb()
  _resetUploadRateLimitForTests()
  _resetUploadInFlightForTests()
})

describe('sniffImageMime', () => {
  it('recognises the four accepted formats from their bytes', () => {
    expect(sniffImageMime(PNG)).toBe('image/png')
    expect(sniffImageMime(JPEG)).toBe('image/jpeg')
    expect(sniffImageMime(GIF)).toBe('image/gif')
    expect(sniffImageMime(WEBP)).toBe('image/webp')
  })

  it('refuses SVG, empty and unknown bytes', () => {
    expect(sniffImageMime(SVG)).toBeNull()
    expect(sniffImageMime(new Uint8Array(0))).toBeNull()
    expect(
      sniffImageMime(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])),
    ).toBeNull()
  })
})

describe('POST /api/canvas-assets', () => {
  it('stores an upload from an editor and returns its id', async () => {
    const { editor, boardA } = await setup()
    const resp = await handleCanvasAssetUpload(
      uploadRequest({
        boardId: boardA.id,
        bytes: PNG,
        cookie: await cookieFor(editor.id),
      }),
    )
    expect(resp.status).toBe(200)
    const body = await resp.json()
    expect(body.mime).toBe('image/png')
    expect(body.byteSize).toBe(PNG.byteLength)
    const meta = findCanvasAssetMeta(body.assetId)!
    expect(meta.boardId).toBe(boardA.id)
    expect(meta.createdByUserId).toBe(editor.id)
  })

  it('takes the type from the bytes, not the client MIME type', async () => {
    const { editor, boardA } = await setup()
    const resp = await handleCanvasAssetUpload(
      uploadRequest({
        boardId: boardA.id,
        bytes: JPEG,
        clientType: 'image/png',
        cookie: await cookieFor(editor.id),
      }),
    )
    expect((await resp.json()).mime).toBe('image/jpeg')
  })

  it('answers 401 without a session and stores nothing', async () => {
    const { boardA } = await setup()
    const resp = await handleCanvasAssetUpload(
      uploadRequest({ boardId: boardA.id, bytes: PNG }),
    )
    expect(resp.status).toBe(401)
    expect(db.prepare('SELECT COUNT(*) AS n FROM "CanvasAsset"').get()!.n).toBe(
      0,
    )
  })

  it('answers 404 for a viewer, a stranger and an unknown board, and stores nothing', async () => {
    const { viewer, stranger, boardA } = await setup()
    for (const [userId, boardId] of [
      [viewer.id, boardA.id],
      [stranger.id, boardA.id],
      [viewer.id, genId()],
    ]) {
      const resp = await handleCanvasAssetUpload(
        uploadRequest({ boardId, bytes: PNG, cookie: await cookieFor(userId) }),
      )
      expect(resp.status).toBe(404)
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM "CanvasAsset"').get()!.n).toBe(
      0,
    )
  })

  it('refuses SVG with 415', async () => {
    const { editor, boardA } = await setup()
    const resp = await handleCanvasAssetUpload(
      uploadRequest({
        boardId: boardA.id,
        bytes: SVG,
        filename: 'a.svg',
        clientType: 'image/svg+xml',
        cookie: await cookieFor(editor.id),
      }),
    )
    expect(resp.status).toBe(415)
    expect(db.prepare('SELECT COUNT(*) AS n FROM "CanvasAsset"').get()!.n).toBe(
      0,
    )
  })

  it('refuses a file over 10 MB with 413', async () => {
    const { editor, boardA } = await setup()
    const big = new Uint8Array(MAX_ASSET_BYTES + 1)
    big.set(PNG)
    const resp = await handleCanvasAssetUpload(
      uploadRequest({
        boardId: boardA.id,
        bytes: big,
        cookie: await cookieFor(editor.id),
      }),
    )
    expect(resp.status).toBe(413)
    expect(db.prepare('SELECT COUNT(*) AS n FROM "CanvasAsset"').get()!.n).toBe(
      0,
    )
  })

  it('refuses early when Content-Length declares an oversized body', async () => {
    const { editor, boardA } = await setup()
    const req = new Request(
      `http://localhost:3000/api/canvas-assets?boardId=${boardA.id}`,
      {
        method: 'POST',
        headers: {
          cookie: await cookieFor(editor.id),
          'content-type': 'multipart/form-data; boundary=x',
          'content-length': String(MAX_ASSET_BYTES * 2),
        },
        body: 'x',
      },
    )
    expect((await handleCanvasAssetUpload(req)).status).toBe(413)
  })

  it('refuses a body that is not multipart with 400', async () => {
    const { editor, boardA } = await setup()
    const req = new Request(
      `http://localhost:3000/api/canvas-assets?boardId=${boardA.id}`,
      {
        method: 'POST',
        headers: {
          cookie: await cookieFor(editor.id),
          'content-type': 'application/json',
        },
        body: '{}',
      },
    )
    expect((await handleCanvasAssetUpload(req)).status).toBe(400)
  })

  it('answers 429 after 60 uploads in a window', async () => {
    const { editor, boardA } = await setup()
    const cookie = await cookieFor(editor.id)
    let last = 200
    for (let i = 0; i < 61; i++) {
      last = (
        await handleCanvasAssetUpload(
          uploadRequest({ boardId: boardA.id, bytes: PNG, cookie }),
        )
      ).status
    }
    expect(last).toBe(429)
  })

  it('refuses a cross-site Origin with 403 and stores nothing', async () => {
    const { editor, boardA } = await setup()
    const resp = await handleCanvasAssetUpload(
      uploadRequest({
        boardId: boardA.id,
        bytes: PNG,
        cookie: await cookieFor(editor.id),
        origin: 'https://evil.example',
      }),
    )
    expect(resp.status).toBe(403)
    expect(db.prepare('SELECT COUNT(*) AS n FROM "CanvasAsset"').get()!.n).toBe(
      0,
    )
  })

  it('accepts the app origin and a LAN origin outside production', async () => {
    const { editor, boardA } = await setup()
    const cookie = await cookieFor(editor.id)
    for (const origin of [
      'http://localhost:3000',
      'http://192.168.1.20:3001',
    ]) {
      const resp = await handleCanvasAssetUpload(
        uploadRequest({ boardId: boardA.id, bytes: PNG, cookie, origin }),
      )
      expect(resp.status).toBe(200)
    }
  })

  it('refuses Sec-Fetch-Site cross-site and same-site when Origin is absent', async () => {
    const { editor, boardA } = await setup()
    const cookie = await cookieFor(editor.id)
    for (const secFetchSite of ['cross-site', 'same-site']) {
      const resp = await handleCanvasAssetUpload(
        uploadRequest({ boardId: boardA.id, bytes: PNG, cookie, secFetchSite }),
      )
      expect(resp.status).toBe(403)
    }
    const ok = await handleCanvasAssetUpload(
      uploadRequest({
        boardId: boardA.id,
        bytes: PNG,
        cookie,
        secFetchSite: 'same-origin',
      }),
    )
    expect(ok.status).toBe(200)
  })

  it('answers 404 without reading the body when the caller has no access', async () => {
    const { stranger } = await setup()
    let pulled = false
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled = true
        },
      },
      { highWaterMark: 0 },
    )
    const resp = await handleCanvasAssetUpload(
      new Request(
        `http://localhost:3000/api/canvas-assets?boardId=${genId()}`,
        {
          method: 'POST',
          headers: {
            cookie: await cookieFor(stranger.id),
            'content-type': 'multipart/form-data; boundary=x',
          },
          body,
          duplex: 'half',
        } as RequestInit,
      ),
    )
    expect(resp.status).toBe(404)
    expect(pulled).toBe(false)
  })

  it('answers 400 when the boardId query parameter is missing', async () => {
    const { editor } = await setup()
    const resp = await handleCanvasAssetUpload(
      new Request('http://localhost:3000/api/canvas-assets', {
        method: 'POST',
        headers: {
          cookie: await cookieFor(editor.id),
          'content-type': 'multipart/form-data; boundary=x',
        },
        body: 'x',
      }),
    )
    expect(resp.status).toBe(400)
  })

  it('allows 3 uploads in flight per user, answers 429 for a 4th, and releases on every exit', async () => {
    const { editor, boardA } = await setup()
    const cookie = await cookieFor(editor.id)
    const stalled = () => {
      let controller!: ReadableStreamDefaultController<Uint8Array>
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c
        },
      })
      const request = new Request(
        `http://localhost:3000/api/canvas-assets?boardId=${boardA.id}`,
        {
          method: 'POST',
          headers: {
            cookie,
            'content-type': 'multipart/form-data; boundary=x',
          },
          body,
          duplex: 'half',
        } as RequestInit,
      )
      return { request, controller }
    }
    const held = [stalled(), stalled(), stalled()]
    const pending = held.map((h) => handleCanvasAssetUpload(h.request))
    await new Promise((r) => setTimeout(r, 100))

    const fourth = await handleCanvasAssetUpload(
      uploadRequest({ boardId: boardA.id, bytes: PNG, cookie }),
    )
    expect(fourth.status).toBe(429)
    expect(fourth.headers.get('Retry-After')).toBe('1')
    expect(((await fourth.json()) as { error: string }).error).toBe(
      'UPLOADS_IN_FLIGHT',
    )

    // The three slots free themselves when their uploads end, however they end.
    for (const h of held) h.controller.error(new Error('client went away'))
    await Promise.allSettled(pending)
    const fifth = await handleCanvasAssetUpload(
      uploadRequest({ boardId: boardA.id, bytes: PNG, cookie }),
    )
    expect(fifth.status).toBe(200)
  })
})

describe('GET /api/canvas-assets/:assetId', () => {
  async function stored(boardId: string, userId: string | null = null) {
    return insertCanvasAsset({
      boardId,
      mime: 'image/png',
      bytes: PNG,
      createdByUserId: userId,
    })
  }

  it('serves the bytes to a viewer with the hardening headers', async () => {
    const { viewer, boardA } = await setup()
    const asset = await stored(boardA.id)
    const resp = await handleCanvasAssetGet(
      getRequest(asset.id, { cookie: await cookieFor(viewer.id) }),
      asset.id,
    )
    expect(resp.status).toBe(200)
    expect(resp.headers.get('content-type')).toBe('image/png')
    expect(resp.headers.get('x-content-type-options')).toBe('nosniff')
    expect(resp.headers.get('content-security-policy')).toBe(
      "default-src 'none'",
    )
    expect(resp.headers.get('cache-control')).toBe('private, max-age=3600')
    expect(Array.from(new Uint8Array(await resp.arrayBuffer()))).toEqual(
      Array.from(PNG),
    )
  })

  it('answers 404 to anonymous, stranger, and unknown ids', async () => {
    const { stranger, boardA } = await setup()
    const asset = await stored(boardA.id)
    expect(
      (await handleCanvasAssetGet(getRequest(asset.id), asset.id)).status,
    ).toBe(404)
    expect(
      (
        await handleCanvasAssetGet(
          getRequest(asset.id, { cookie: await cookieFor(stranger.id) }),
          asset.id,
        )
      ).status,
    ).toBe(404)
    const missing = genId()
    expect(
      (await handleCanvasAssetGet(getRequest(missing), missing)).status,
    ).toBe(404)
  })

  it('answers 404 once the user lost access to the project', async () => {
    const { viewer, project, boardA } = await setup()
    const asset = await stored(boardA.id)
    const cookie = await cookieFor(viewer.id)
    db.prepare(
      'DELETE FROM "ProjectMember" WHERE "projectId" = ? AND "userId" = ?',
    ).run(project.id, viewer.id)
    expect(
      (await handleCanvasAssetGet(getRequest(asset.id, { cookie }), asset.id))
        .status,
    ).toBe(404)
  })

  it('serves with a valid share token for the same board only', async () => {
    const { owner, boardA, boardB } = await setup()
    const token = generateOpaqueToken()
    await createCanvasBoardShareLink({
      canvasBoardId: boardA.id,
      tokenHash: hashOpaqueToken(token),
      createdByUserId: owner.id,
      expiresInHours: 24,
    })
    const own = await stored(boardA.id)
    const other = await stored(boardB.id)
    const ok = await handleCanvasAssetGet(
      getRequest(own.id, { query: `?share=${token}` }),
      own.id,
    )
    expect(ok.status).toBe(200)
    const wrongBoard = await handleCanvasAssetGet(
      getRequest(other.id, { query: `?share=${token}` }),
      other.id,
    )
    expect(wrongBoard.status).toBe(404)
  })

  it('answers 404 for an unknown, expired or revoked share token', async () => {
    const { owner, boardA } = await setup()
    const asset = await stored(boardA.id)
    expect(
      (
        await handleCanvasAssetGet(
          getRequest(asset.id, { query: '?share=nope' }),
          asset.id,
        )
      ).status,
    ).toBe(404)

    const expired = generateOpaqueToken()
    await createCanvasBoardShareLink({
      canvasBoardId: boardA.id,
      tokenHash: hashOpaqueToken(expired),
      createdByUserId: owner.id,
      expiresInHours: 24,
    })
    db.prepare(
      'UPDATE "CanvasBoardShareLink" SET "expiresAt" = ? WHERE "tokenHash" = ?',
    ).run(Date.now() - 1000, hashOpaqueToken(expired))
    expect(
      (
        await handleCanvasAssetGet(
          getRequest(asset.id, { query: `?share=${expired}` }),
          asset.id,
        )
      ).status,
    ).toBe(404)

    const revoked = generateOpaqueToken()
    await createCanvasBoardShareLink({
      canvasBoardId: boardA.id,
      tokenHash: hashOpaqueToken(revoked),
      createdByUserId: owner.id,
      expiresInHours: 24,
    })
    db.prepare(
      'UPDATE "CanvasBoardShareLink" SET "revokedAt" = ? WHERE "tokenHash" = ?',
    ).run(Date.now(), hashOpaqueToken(revoked))
    expect(
      (
        await handleCanvasAssetGet(
          getRequest(asset.id, { query: `?share=${revoked}` }),
          asset.id,
        )
      ).status,
    ).toBe(404)
  })

  it('serves with a render token for the same board, not for another', async () => {
    const { viewer, boardA, boardB } = await setup()
    const own = await stored(boardA.id)
    const other = await stored(boardB.id)
    const { token } = await signRenderToken({
      sub: viewer.id,
      kind: 'canvas',
      boardId: boardA.id,
    })
    expect(
      (
        await handleCanvasAssetGet(
          getRequest(own.id, { query: `?render=${token}` }),
          own.id,
        )
      ).status,
    ).toBe(200)
    expect(
      (
        await handleCanvasAssetGet(
          getRequest(other.id, { query: `?render=${token}` }),
          other.id,
        )
      ).status,
    ).toBe(404)
  })

  it('answers 404 for a render token whose subject has no access', async () => {
    const { stranger, boardA } = await setup()
    const asset = await stored(boardA.id)
    const { token } = await signRenderToken({
      sub: stranger.id,
      kind: 'canvas',
      boardId: boardA.id,
    })
    expect(
      (
        await handleCanvasAssetGet(
          getRequest(asset.id, { query: `?render=${token}` }),
          asset.id,
        )
      ).status,
    ).toBe(404)
  })

  it('answers 404 for a whiteboard-kind render token and a garbage token', async () => {
    const { viewer, boardA } = await setup()
    const asset = await stored(boardA.id)
    const { token } = await signRenderToken({
      sub: viewer.id,
      kind: 'whiteboard',
      boardId: boardA.id,
    })
    expect(
      (
        await handleCanvasAssetGet(
          getRequest(asset.id, { query: `?render=${token}` }),
          asset.id,
        )
      ).status,
    ).toBe(404)
    expect(
      (
        await handleCanvasAssetGet(
          getRequest(asset.id, { query: '?render=garbage' }),
          asset.id,
        )
      ).status,
    ).toBe(404)
  })
})
