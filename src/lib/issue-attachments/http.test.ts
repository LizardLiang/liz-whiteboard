// @vitest-environment node
// src/lib/issue-attachments/http.test.ts
// Upload and download handlers against the real database, real sessions, real
// role checks and a throwaway attachments directory.

import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import {
  DOWNLOAD_SECURITY_HEADERS,
  MAX_UPLOADS_IN_FLIGHT_PER_USER,
  _resetAttachmentRateLimitsForTests,
  handleDownloadRequest,
  handleUploadRequest,
} from './http'
import { attachmentsDir, blobPath, listBlobs } from './storage'
import { stopAttachmentSweepForTests } from './sweep'
import { createUserSession } from '@/lib/auth/session'
import { upsertProjectMember } from '@/data/permission'
import { createIssueBoard } from '@/data/issue-board'
import { createIssue, findIssueById } from '@/data/issue'
import {
  STAGED_TTL_MS,
  claimStagedAttachmentsSync,
  deleteIssueAttachment,
  findIssueAttachmentById,
  listIssueAttachments,
  storeIssueAttachment,
  sweepIssueAttachments,
} from '@/data/issue-attachment'
import { db } from '@/db'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'
import { withSlowBody } from '@/test/slow-body'

const root = mkdtempSync(join(tmpdir(), 'issue-att-http-'))
process.env.ISSUE_ATTACHMENTS_DIR = join(root, 'attachments')

afterAll(() => {
  stopAttachmentSweepForTests()
  rmSync(root, { recursive: true, force: true })
})

const PNG = Uint8Array.from([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  ...new Array(24).fill(7),
])

beforeEach(() => {
  resetDb()
  _resetAttachmentRateLimitsForTests()
  rmSync(process.env.ISSUE_ATTACHMENTS_DIR!, { recursive: true, force: true })
})

async function world() {
  const owner = makeUser()
  const viewer = makeUser()
  const editor = makeUser()
  const outsider = makeUser()
  const project = makeProject({ ownerId: owner.id })
  await upsertProjectMember({
    projectId: project.id,
    userId: viewer.id,
    role: 'VIEWER',
  })
  await upsertProjectMember({
    projectId: project.id,
    userId: editor.id,
    role: 'EDITOR',
  })
  const board = await createIssueBoard({ name: 'B', projectId: project.id })
  const cookies: Record<string, string> = {}
  for (const [name, user] of Object.entries({
    owner,
    viewer,
    editor,
    outsider,
  })) {
    const { token } = await createUserSession(user.id, false)
    cookies[name] = `session_token=${token}`
  }
  return { owner, viewer, editor, outsider, project, board, cookies }
}

function upload(opts: {
  cookie?: string
  boardId: string
  issueId?: string
  name: string
  type: string
  bytes: Uint8Array
}): Request {
  const form = new FormData()
  form.set(
    'file',
    new File([new Uint8Array(opts.bytes)], opts.name, { type: opts.type }),
  )
  const query = new URLSearchParams({ boardId: opts.boardId })
  if (opts.issueId) query.set('issueId', opts.issueId)
  return new Request(`http://localhost/api/issue-attachments?${query}`, {
    method: 'POST',
    body: form,
    headers: opts.cookie ? { cookie: opts.cookie } : {},
  })
}
function download(id: string, cookie?: string): Promise<Response> {
  return handleDownloadRequest(
    new Request(`http://localhost/api/issue-attachments/${id}`, {
      headers: cookie ? { cookie } : {},
    }),
    id,
  )
}

const attachmentRows = () =>
  (
    db.prepare('SELECT COUNT(*) AS n FROM "IssueAttachment"').get() as {
      n: number
    }
  ).n

describe('Upload is accepted only from our own pages', () => {
  const png = (w: Awaited<ReturnType<typeof world>>) =>
    upload({
      cookie: w.cookies.editor,
      boardId: w.board.id,
      name: 'a.png',
      type: 'image/png',
      bytes: PNG,
    })

  it.each([
    [
      'a sibling origin of the same site',
      { origin: 'http://localhost:9999', 'sec-fetch-site': 'same-site' },
    ],
    ['a foreign origin', { origin: 'https://evil.example' }],
    ['a same-site request without Origin', { 'sec-fetch-site': 'same-site' }],
  ])(
    'refuses %s with a valid editor cookie and stores nothing',
    async (_name, headers: Record<string, string>) => {
      // A configured production address: the cookie is read there, so only
      // the origin check can refuse the request.
      vi.stubEnv('NODE_ENV', 'production')
      vi.stubEnv('APP_BASE_URL', 'http://localhost')
      try {
        const w = await world()
        const request = png(w)
        for (const [name, value] of Object.entries(headers)) {
          request.headers.set(name, value)
        }
        request.headers.set('host', 'localhost')

        const res = await handleUploadRequest(request)

        expect(res.status).toBe(403)
        expect(attachmentRows()).toBe(0)
      } finally {
        vi.unstubAllEnvs()
      }
    },
  )

  it('stores an upload whose Origin is the request Host', async () => {
    const w = await world()
    const request = png(w)
    request.headers.set('origin', 'http://localhost')
    request.headers.set('host', 'localhost')
    request.headers.set('sec-fetch-site', 'same-origin')

    expect((await handleUploadRequest(request)).status).toBe(201)
    expect(attachmentRows()).toBe(1)
  })
})

describe('Uploaded file has no execute permission', () => {
  it.each([
    ['run.sh', '#!/bin/sh\necho hi\n'],
    ['tool.exe', 'MZ\u0090\u0000\u0003'],
  ])(
    'stores %s without an execute bit and serves it as attachment',
    async (name, body) => {
      const w = await world()
      const res = await handleUploadRequest(
        upload({
          cookie: w.cookies.editor,
          boardId: w.board.id,
          name,
          type: 'application/x-sh',
          bytes: new TextEncoder().encode(body),
        }),
      )
      expect(res.status).toBe(201)
      const stored = (await res.json()) as {
        id: string
        kind: string
        url: string
      }
      expect(stored.kind).toBe('file')
      expect(stored.url).toBe(`/api/issue-attachments/${stored.id}`)

      const row = (await findIssueAttachmentById(stored.id))!
      const path = blobPath(row.sha256)
      // Only the hash names the file: no extension, no client-chosen text.
      expect(path.endsWith(row.sha256)).toBe(true)
      expect(path).not.toContain(name)
      if (process.platform !== 'win32') {
        expect(statSync(path).mode & 0o111).toBe(0)
      }

      const got = await download(stored.id, w.cookies.viewer)
      expect(got.status).toBe(200)
      expect(got.headers.get('content-type')).toBe('application/octet-stream')
      expect(got.headers.get('content-disposition')).toMatch(/^attachment;/)
      expect(await got.text()).toBe(body)
    },
  )
})

describe('Active content is refused', () => {
  it.each([
    ['logo.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ['page.html', 'text/html', '<html><script>alert(1)</script></html>'],
    ['feed.xml', 'application/xml', '<?xml version="1.0"?><a/>'],
    ['sneaky.png', 'image/png', '<svg onload="alert(1)"></svg>'],
  ])('rejects %s and stores nothing', async (name, type, body) => {
    const w = await world()
    const res = await handleUploadRequest(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        name,
        type,
        bytes: new TextEncoder().encode(body),
      }),
    )
    expect(res.status).toBe(415)
    expect(((await res.json()) as { message: string }).message).toMatch(
      /SVG, HTML and XML|do not match/,
    )
    expect(attachmentRows()).toBe(0)
    expect(listBlobs()).toHaveLength(0)
  })

  it('rejects an image whose magic bytes do not match its type', async () => {
    const w = await world()
    const res = await handleUploadRequest(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        name: 'a.gif',
        type: 'image/gif',
        bytes: PNG,
      }),
    )
    expect(res.status).toBe(415)
    expect(attachmentRows()).toBe(0)
    expect(listBlobs()).toHaveLength(0)
  })

  it('rejects a file over 25 MB with 413', async () => {
    const w = await world()
    const res = await handleUploadRequest(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        name: 'big.bin',
        type: '',
        bytes: new Uint8Array(25 * 1024 * 1024 + 1),
      }),
    )
    expect(res.status).toBe(413)
    expect(attachmentRows()).toBe(0)
  })
})

describe('download headers', () => {
  it('serves a verified image inline with the exact security headers', async () => {
    const w = await world()
    const res = await handleUploadRequest(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        name: 'shot.png',
        type: 'image/png',
        bytes: PNG,
      }),
    )
    const stored = (await res.json()) as { id: string; kind: string }
    expect(stored.kind).toBe('image')

    const got = await download(stored.id, w.cookies.viewer)
    expect(got.status).toBe(200)
    expect(got.headers.get('x-content-type-options')).toBe('nosniff')
    expect(got.headers.get('content-security-policy')).toBe(
      "sandbox; default-src 'none'",
    )
    expect(got.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(got.headers.get('content-type')).toBe('image/png')
    expect(got.headers.get('content-disposition')).toMatch(/^inline;/)
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(PNG)
    expect(DOWNLOAD_SECURITY_HEADERS).toEqual({
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'Cross-Origin-Resource-Policy': 'same-origin',
    })
  })

  it('serves a non-image with nosniff, sandbox CSP, CORP, octet-stream and attachment', async () => {
    const w = await world()
    const res = await handleUploadRequest(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        name: 'we"ird;name.sh',
        type: 'text/html',
        bytes: new TextEncoder().encode('echo hi'),
      }),
    )
    // text/html is refused by claimed type; resend as a plain script.
    expect(res.status).toBe(415)
    const ok = await handleUploadRequest(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        name: 'we"ird;name.sh',
        type: 'text/x-shellscript',
        bytes: new TextEncoder().encode('echo hi'),
      }),
    )
    const stored = (await ok.json()) as { id: string }
    const got = await download(stored.id, w.cookies.editor)
    for (const [key, value] of Object.entries(DOWNLOAD_SECURITY_HEADERS)) {
      expect(got.headers.get(key)).toBe(value)
    }
    expect(got.headers.get('content-type')).toBe('application/octet-stream')
    const disposition = got.headers.get('content-disposition')!
    expect(disposition).toMatch(/^attachment; filename="we_ird_name\.sh"/)
  })

  it('serves a row whose stored type was tampered with as an attachment', async () => {
    const w = await world()
    const res = await handleUploadRequest(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        name: 'x.bin',
        type: '',
        bytes: new TextEncoder().encode('hello'),
      }),
    )
    const stored = (await res.json()) as { id: string }
    db.prepare(
      `UPDATE "IssueAttachment" SET "kind" = 'image', "mimeType" = 'text/html' WHERE "id" = ?`,
    ).run(stored.id)
    const got = await download(stored.id, w.cookies.editor)
    expect(got.headers.get('content-type')).toBe('application/octet-stream')
    expect(got.headers.get('content-disposition')).toMatch(/^attachment;/)
  })
})

describe('access control', () => {
  it('lets a VIEWER download but not upload', async () => {
    const w = await world()
    const stored = (await (
      await handleUploadRequest(
        upload({
          cookie: w.cookies.editor,
          boardId: w.board.id,
          name: 'a.png',
          type: 'image/png',
          bytes: PNG,
        }),
      )
    ).json()) as { id: string }

    expect((await download(stored.id, w.cookies.viewer)).status).toBe(200)
    const denied = await handleUploadRequest(
      upload({
        cookie: w.cookies.viewer,
        boardId: w.board.id,
        name: 'b.png',
        type: 'image/png',
        bytes: PNG,
      }),
    )
    expect(denied.status).toBe(403)
    expect(attachmentRows()).toBe(1)
  })

  it('answers a non-member exactly like a missing attachment, and refuses anonymous callers', async () => {
    const w = await world()
    const stored = (await (
      await handleUploadRequest(
        upload({
          cookie: w.cookies.editor,
          boardId: w.board.id,
          name: 'a.png',
          type: 'image/png',
          bytes: PNG,
        }),
      )
    ).json()) as { id: string }

    const outsider = await download(stored.id, w.cookies.outsider)
    const missing = await download(
      '00000000-0000-4000-8000-000000000000',
      w.cookies.outsider,
    )
    expect(outsider.status).toBe(404)
    expect(missing.status).toBe(404)
    expect(await outsider.text()).toBe(await missing.text())
    expect((await download(stored.id)).status).toBe(401)

    const anon = await handleUploadRequest(
      upload({
        boardId: w.board.id,
        name: 'a.png',
        type: 'image/png',
        bytes: PNG,
      }),
    )
    expect(anon.status).toBe(401)
    const out = await handleUploadRequest(
      upload({
        cookie: w.cookies.outsider,
        boardId: w.board.id,
        name: 'a.png',
        type: 'image/png',
        bytes: PNG,
      }),
    )
    expect(out.status).toBe(403)
  })

  it('refuses an issueId from another board', async () => {
    const w = await world()
    const other = await createIssueBoard({
      name: 'Other',
      projectId: w.project.id,
    })
    const issue = await createIssue(
      { boardId: other.id, title: 't' },
      w.owner.id,
    )
    const res = await handleUploadRequest(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        issueId: issue.id,
        name: 'a.png',
        type: 'image/png',
        bytes: PNG,
      }),
    )
    expect(res.status).toBe(403)
    expect(attachmentRows()).toBe(0)
  })

  it('rate-limits uploads per user', async () => {
    const w = await world()
    let last = 201
    for (let i = 0; i < 61; i++) {
      const res = await handleUploadRequest(
        upload({
          cookie: w.cookies.editor,
          boardId: w.board.id,
          name: 'a.png',
          type: 'image/png',
          bytes: PNG,
        }),
      )
      last = res.status
    }
    expect(last).toBe(429)
  })
})

describe('Paste into a new issue', () => {
  async function stage(w: Awaited<ReturnType<typeof world>>) {
    const res = await handleUploadRequest(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        name: 'pasted.png',
        type: 'image/png',
        bytes: PNG,
      }),
    )
    expect(res.status).toBe(201)
    return (await res.json()) as { id: string; url: string; issueId: null }
  }

  it('stages the image, then attaches it when the issue is created', async () => {
    const w = await world()
    const staged = await stage(w)
    expect(staged.issueId).toBeNull()
    expect((await download(staged.id, w.cookies.editor)).status).toBe(200)

    const issue = await createIssue(
      {
        boardId: w.board.id,
        title: 'with image',
        notes: `![pasted](${staged.url})`,
      },
      w.editor.id,
    )
    const row = (await findIssueAttachmentById(staged.id))!
    expect(row.issueId).toBe(issue.id)
    expect(await listIssueAttachments(issue.id)).toHaveLength(1)
  })

  it('leaves a staged upload unclaimed when its URL is not in the notes', async () => {
    const w = await world()
    const staged = await stage(w)
    await createIssue(
      { boardId: w.board.id, title: 'no image', notes: 'plain' },
      w.editor.id,
    )
    expect((await findIssueAttachmentById(staged.id))!.issueId).toBeNull()
  })

  it('does not let another user claim a staged upload', async () => {
    const w = await world()
    const staged = await stage(w)
    await createIssue(
      { boardId: w.board.id, title: 'thief', notes: staged.url },
      w.owner.id,
    )
    expect((await findIssueAttachmentById(staged.id))!.issueId).toBeNull()
  })

  it('uploading the same bytes twice reuses the staged row', async () => {
    const w = await world()
    const a = await stage(w)
    const b = await stage(w)
    expect(b.id).toBe(a.id)
    expect(attachmentRows()).toBe(1)
  })

  it('sweeps an unclaimed staged upload after 24 hours and removes its blob', async () => {
    const w = await world()
    const staged = await stage(w)
    const row = (await findIssueAttachmentById(staged.id))!
    expect(listBlobs()).toHaveLength(1)

    // Not yet 24 h: kept.
    expect(
      sweepIssueAttachments(Date.now() + STAGED_TTL_MS - 60_000),
    ).toMatchObject({
      stagedRemoved: 0,
    })
    expect(await findIssueAttachmentById(staged.id)).not.toBeNull()

    const result = sweepIssueAttachments(Date.now() + STAGED_TTL_MS + 60_000)
    expect(result.stagedRemoved).toBe(1)
    expect(await findIssueAttachmentById(staged.id)).toBeNull()
    expect(listBlobs()).toHaveLength(0)
    expect(() => statSync(blobPath(row.sha256))).toThrow()
  })

  it('keeps the blob when another row still references it', async () => {
    const w = await world()
    const staged = await stage(w)
    const issue = await createIssue(
      { boardId: w.board.id, title: 'kept' },
      w.editor.id,
    )
    const direct = (await (
      await handleUploadRequest(
        upload({
          cookie: w.cookies.editor,
          boardId: w.board.id,
          issueId: issue.id,
          name: 'pasted.png',
          type: 'image/png',
          bytes: PNG,
        }),
      )
    ).json()) as { id: string }

    sweepIssueAttachments(Date.now() + STAGED_TTL_MS + 60_000)
    expect(await findIssueAttachmentById(staged.id)).toBeNull()
    expect(await findIssueAttachmentById(direct.id)).not.toBeNull()
    expect(listBlobs()).toHaveLength(1)
  })

  it('never sweeps a claimed attachment', async () => {
    const w = await world()
    const staged = await stage(w)
    await createIssue(
      { boardId: w.board.id, title: 'claimed', notes: staged.url },
      w.editor.id,
    )
    sweepIssueAttachments(Date.now() + STAGED_TTL_MS * 10)
    expect(await findIssueAttachmentById(staged.id)).not.toBeNull()
    expect(listBlobs()).toHaveLength(1)
  })

  it('removes blobs left behind by a cascaded delete, once past the grace period', async () => {
    const w = await world()
    const issue = await createIssue(
      { boardId: w.board.id, title: 'doomed' },
      w.editor.id,
    )
    await handleUploadRequest(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        issueId: issue.id,
        name: 'a.png',
        type: 'image/png',
        bytes: PNG,
      }),
    )
    db.prepare('DELETE FROM "Issue" WHERE "id" = ?').run(issue.id)
    expect(attachmentRows()).toBe(0)
    expect(listBlobs()).toHaveLength(1)
    expect(sweepIssueAttachments().blobsRemoved).toBe(0)
    expect(
      sweepIssueAttachments(Date.now() + 2 * 60 * 60 * 1000).blobsRemoved,
    ).toBe(1)
    expect(listBlobs()).toHaveLength(0)
  })

  it('removing the last attachment deletes the blob', async () => {
    const w = await world()
    const staged = await stage(w)
    await deleteIssueAttachment(staged.id)
    expect(listBlobs()).toHaveLength(0)
    expect(attachmentsDir()).toBe(process.env.ISSUE_ATTACHMENTS_DIR)
  })

  it('claimStagedAttachmentsSync ignores a missing creator and empty notes', async () => {
    const w = await world()
    const staged = await stage(w)
    const issue = await createIssue(
      { boardId: w.board.id, title: 'x' },
      w.editor.id,
    )
    expect(
      claimStagedAttachmentsSync(w.board.id, issue.id, staged.url, null),
    ).toBe(staged.url)
    expect(
      claimStagedAttachmentsSync(w.board.id, issue.id, '', w.editor.id),
    ).toBe('')
  })

  it('rewrites a duplicate embed to the attached row and refreshes a re-staged upload', async () => {
    const w = await world()
    const a = await stage(w)
    // Same bytes under a second staged row (e.g. another user's), same board.
    const other = makeUser()
    await upsertProjectMember({
      projectId: w.project.id,
      userId: other.id,
      role: 'EDITOR',
    })
    const { token } = await createUserSession(other.id, false)
    const b = (await (
      await handleUploadRequest(
        upload({
          cookie: `session_token=${token}`,
          boardId: w.board.id,
          name: 'pasted.png',
          type: 'image/png',
          bytes: PNG,
        }),
      )
    ).json()) as { id: string; url: string }
    expect(b.id).not.toBe(a.id)
    db.prepare(
      'UPDATE "IssueAttachment" SET "createdById" = ? WHERE "id" = ?',
    ).run(w.editor.id, b.id)
    const issue = await createIssue(
      { boardId: w.board.id, title: 'dup', notes: `${a.url}\n${b.url}` },
      w.editor.id,
    )
    const stored = (await findIssueById(issue.id))!
    expect(stored.notes).toBe(`${a.url}\n${a.url}`)
    expect(await listIssueAttachments(issue.id)).toHaveLength(1)

    // Re-uploading restarts the expiry clock of a staged row.
    const c = await stage(w)
    db.prepare(
      'UPDATE "IssueAttachment" SET "createdAt" = ? WHERE "id" = ?',
    ).run(1, b.id)
    const again = (await (
      await handleUploadRequest(
        upload({
          cookie: `session_token=${token}`,
          boardId: w.board.id,
          name: 'pasted.png',
          type: 'image/png',
          bytes: Uint8Array.from([...PNG, 1]),
        }),
      )
    ).json()) as { id: string }
    expect(c.id).toBeTruthy()
    const restaged = (await (
      await handleUploadRequest(
        upload({
          cookie: `session_token=${token}`,
          boardId: w.board.id,
          name: 'pasted.png',
          type: 'image/png',
          bytes: Uint8Array.from([...PNG, 1]),
        }),
      )
    ).json()) as { id: string }
    expect(restaged.id).toBe(again.id)
    db.prepare(
      'UPDATE "IssueAttachment" SET "createdAt" = ? WHERE "id" = ?',
    ).run(1, again.id)
    await handleUploadRequest(
      upload({
        cookie: `session_token=${token}`,
        boardId: w.board.id,
        name: 'pasted.png',
        type: 'image/png',
        bytes: Uint8Array.from([...PNG, 1]),
      }),
    )
    sweepIssueAttachments()
    expect(await findIssueAttachmentById(again.id)).not.toBeNull()
  })
})

describe('Attachment uploads push to the board', () => {
  it('announces an upload to an existing issue, and stays quiet for a staged one', async () => {
    const w = await world()
    const issue = await createIssue(
      { boardId: w.board.id, title: 't' },
      w.owner.id,
    )
    const pushed: Array<{ ns: string; event: string; payload: unknown }> = []
    ;(globalThis as { __lizSocketIO?: unknown }).__lizSocketIO = {
      of: (ns: string) => ({
        to: (room: string) => ({
          emit: (event: string, payload: unknown) =>
            pushed.push({ ns: `${ns}#${room}`, event, payload }),
        }),
      }),
    }
    try {
      const staged = await handleUploadRequest(
        upload({
          cookie: w.cookies.editor,
          boardId: w.board.id,
          name: 'a.png',
          type: 'image/png',
          bytes: PNG,
        }),
      )
      expect(staged.status).toBe(201)
      expect(pushed).toEqual([])

      const attached = await handleUploadRequest(
        upload({
          cookie: w.cookies.editor,
          boardId: w.board.id,
          issueId: issue.id,
          name: 'b.bin',
          type: '',
          bytes: new TextEncoder().encode('data'),
        }),
      )
      expect(attached.status).toBe(201)
      expect(pushed).toEqual([
        {
          ns: `/issues/${w.board.id}#viewers`,
          event: 'issue:changed',
          payload: { boardId: w.board.id, issueIds: [issue.id] },
        },
      ])
    } finally {
      delete (globalThis as { __lizSocketIO?: unknown }).__lizSocketIO
    }
  })
})

/** A chunked multipart request with no Content-Length, counting the chunks the server pulls. */
function streamedUpload(opts: {
  cookie?: string
  boardId: string
  chunks: number
  chunkBytes: number
  contentLength?: string
}): { request: Request; pulled: () => number } {
  let pulled = 0
  const boundary = 'xBOUNDARYx'
  const head = new TextEncoder().encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
  )
  // highWaterMark 0: nothing is pulled until a reader asks, so a pull count of 0 means the
  // server never touched the body.
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (pulled === 0) controller.enqueue(head)
        if (pulled >= opts.chunks) {
          controller.close()
          return
        }
        pulled++
        controller.enqueue(new Uint8Array(opts.chunkBytes))
      },
    },
    { highWaterMark: 0 },
  )
  const headers: Record<string, string> = {
    'content-type': `multipart/form-data; boundary=${boundary}`,
  }
  if (opts.cookie) headers.cookie = opts.cookie
  if (opts.contentLength) headers['content-length'] = opts.contentLength
  const request = new Request(
    `http://localhost/api/issue-attachments?boardId=${opts.boardId}`,
    {
      method: 'POST',
      body,
      headers,
      duplex: 'half',
    } as RequestInit,
  )
  return { request, pulled: () => pulled }
}

describe('Upload body is bounded and gated before it is read', () => {
  it('refuses a chunked body with no Content-Length once it passes the limit, without reading the rest', async () => {
    const w = await world()
    const { request, pulled } = streamedUpload({
      cookie: w.cookies.editor,
      boardId: w.board.id,
      chunks: 200,
      chunkBytes: 1024 * 1024,
    })
    const res = await handleUploadRequest(request)
    expect(res.status).toBe(413)
    // 25 MB + 1 MB envelope = 26 chunks of 1 MiB, plus the one that crossed the line.
    expect(pulled()).toBeLessThan(40)
    expect(attachmentRows()).toBe(0)
  })

  it('refuses a body that understates its Content-Length', async () => {
    const w = await world()
    const { request, pulled } = streamedUpload({
      cookie: w.cookies.editor,
      boardId: w.board.id,
      chunks: 200,
      chunkBytes: 1024 * 1024,
      contentLength: '10',
    })
    const res = await handleUploadRequest(request)
    expect(res.status).toBe(413)
    expect(pulled()).toBeLessThan(40)
  })

  it('refuses a signed-in user with no role before reading any of the body', async () => {
    const w = await world()
    const { request, pulled } = streamedUpload({
      cookie: w.cookies.outsider,
      boardId: w.board.id,
      chunks: 5,
      chunkBytes: 1024,
    })
    const res = await handleUploadRequest(request)
    expect(res.status).toBe(403)
    expect(pulled()).toBe(0)
  })

  it('refuses a VIEWER and an unknown board before reading any of the body', async () => {
    const w = await world()
    const viewer = streamedUpload({
      cookie: w.cookies.viewer,
      boardId: w.board.id,
      chunks: 5,
      chunkBytes: 1024,
    })
    expect((await handleUploadRequest(viewer.request)).status).toBe(403)
    expect(viewer.pulled()).toBe(0)

    const unknown = streamedUpload({
      cookie: w.cookies.editor,
      boardId: '00000000-0000-4000-8000-000000000000',
      chunks: 5,
      chunkBytes: 1024,
    })
    expect((await handleUploadRequest(unknown.request)).status).toBe(403)
    expect(unknown.pulled()).toBe(0)
  })

  it('refuses an anonymous caller before reading any of the body', async () => {
    const w = await world()
    const { request, pulled } = streamedUpload({
      boardId: w.board.id,
      chunks: 5,
      chunkBytes: 1024,
    })
    expect((await handleUploadRequest(request)).status).toBe(401)
    expect(pulled()).toBe(0)
  })
})

describe('Attachment storage quotas', () => {
  const envKeys = [
    'ISSUE_ATTACHMENT_PROJECT_QUOTA_BYTES',
    'ISSUE_ATTACHMENT_USER_QUOTA_BYTES',
    'ISSUE_ATTACHMENT_MIN_FREE_DISK_BYTES',
  ] as const
  afterEach(() => {
    for (const key of envKeys) delete process.env[key]
  })

  const send = (
    w: Awaited<ReturnType<typeof world>>,
    who: 'editor' | 'owner',
    extra: number,
  ) =>
    handleUploadRequest(
      upload({
        cookie: w.cookies[who],
        boardId: w.board.id,
        name: 'f.bin',
        type: '',
        bytes: new Uint8Array(40).fill(extra),
      }),
    )

  it('refuses an upload that would pass the per-user quota, and says why', async () => {
    const w = await world()
    process.env.ISSUE_ATTACHMENT_USER_QUOTA_BYTES = '100'
    expect((await send(w, 'editor', 1)).status).toBe(201)
    expect((await send(w, 'editor', 2)).status).toBe(201)
    const over = await send(w, 'editor', 3)
    expect(over.status).toBe(413)
    expect(((await over.json()) as { message: string }).message).toMatch(
      /attachment storage/,
    )
    expect(attachmentRows()).toBe(2)
    expect(listBlobs()).toHaveLength(2)
    // Another user still has room.
    expect((await send(w, 'owner', 4)).status).toBe(201)
  })

  it('refuses an upload that would pass the per-project quota', async () => {
    const w = await world()
    process.env.ISSUE_ATTACHMENT_PROJECT_QUOTA_BYTES = '100'
    expect((await send(w, 'editor', 1)).status).toBe(201)
    expect((await send(w, 'owner', 2)).status).toBe(201)
    const over = await send(w, 'editor', 3)
    expect(over.status).toBe(413)
    expect(((await over.json()) as { message: string }).message).toMatch(
      /project/,
    )
  })

  it('still answers a repeat upload of the same bytes once the quota is used', async () => {
    const w = await world()
    process.env.ISSUE_ATTACHMENT_USER_QUOTA_BYTES = '50'
    expect((await send(w, 'editor', 1)).status).toBe(201)
    expect((await send(w, 'editor', 1)).status).toBe(201)
    expect(attachmentRows()).toBe(1)
  })

  it('refuses with 507 when free disk is under the floor', async () => {
    const w = await world()
    process.env.ISSUE_ATTACHMENT_MIN_FREE_DISK_BYTES = String(
      Number.MAX_SAFE_INTEGER,
    )
    const res = await send(w, 'editor', 1)
    expect(res.status).toBe(507)
    expect(((await res.json()) as { message: string }).message).toMatch(
      /disk space/,
    )
    expect(attachmentRows()).toBe(0)
  })
})

describe('Storage failures and sweeps', () => {
  it('removes the blob when the row insert after writeBlob fails', async () => {
    const w = await world()
    await expect(
      storeIssueAttachment({
        boardId: w.board.id,
        issueId: null,
        createdById: 'no-such-user',
        fileName: 'a.bin',
        claimedMime: '',
        bytes: new Uint8Array([1, 2, 3]),
      }),
    ).rejects.toThrow()
    expect(attachmentRows()).toBe(0)
    expect(listBlobs()).toHaveLength(0)
  })

  it('gives a swept staged row the same one-hour blob grace as any orphan', async () => {
    const w = await world()
    const res = await handleUploadRequest(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        name: 'p.png',
        type: 'image/png',
        bytes: PNG,
      }),
    )
    const stored = (await res.json()) as { id: string }
    db.prepare(
      'UPDATE "IssueAttachment" SET "createdAt" = 1 WHERE "id" = ?',
    ).run(stored.id)
    // The row is stale, but another process may have just refreshed the blob.
    expect(sweepIssueAttachments()).toEqual({
      stagedRemoved: 1,
      blobsRemoved: 0,
    })
    expect(listBlobs()).toHaveLength(1)
    expect(
      sweepIssueAttachments(Date.now() + 2 * 60 * 60 * 1000).blobsRemoved,
    ).toBe(1)
  })
})

/** An upload whose body stalls after the first bytes until `finish` is called. */
function stalledUpload(cookie: string, boardId: string) {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const boundary = 'xBOUNDARYx'
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
      c.enqueue(
        new TextEncoder().encode(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="s.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
        ),
      )
    },
  })
  const request = new Request(
    `http://localhost/api/issue-attachments?boardId=${boardId}`,
    {
      method: 'POST',
      body,
      headers: {
        cookie,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      duplex: 'half',
    } as RequestInit,
  )
  return {
    request,
    abort: () => controller.error(new Error('client went away')),
  }
}

describe('Uploads in flight per user (N6)', () => {
  it('a 429 for no free slot does not spend a per-user rate-limit token (S-R3-14)', async () => {
    const w = await world()
    const stalled = Array.from({ length: MAX_UPLOADS_IN_FLIGHT_PER_USER }, () =>
      stalledUpload(w.cookies.editor, w.board.id),
    )
    const running = stalled.map((s) => handleUploadRequest(s.request))
    await new Promise((resolve) => setTimeout(resolve, 100))

    // 100 refusals: more than the 60-per-minute budget they would have spent.
    for (let i = 0; i < 100; i++) {
      const refused = await handleUploadRequest(
        upload({
          cookie: w.cookies.editor,
          boardId: w.board.id,
          name: 'x.bin',
          type: '',
          bytes: new Uint8Array([9]),
        }),
      )
      expect(refused.status).toBe(429)
      expect(refused.headers.get('Retry-After')).toBe('5')
    }

    for (const s of stalled) s.abort()
    await Promise.all(running)
    const after = await handleUploadRequest(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        name: 'y.bin',
        type: '',
        bytes: new Uint8Array([10]),
      }),
    )
    expect(after.status).toBe(201)
  })

  it('answers 429 beyond the slot limit and frees a slot when an upload ends', async () => {
    const w = await world()
    const stalled = Array.from({ length: MAX_UPLOADS_IN_FLIGHT_PER_USER }, () =>
      stalledUpload(w.cookies.editor, w.board.id),
    )
    const running = stalled.map((s) => handleUploadRequest(s.request))
    // Let both reach the body read.
    await new Promise((resolve) => setTimeout(resolve, 100))

    const extra = await handleUploadRequest(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        name: 'a.bin',
        type: '',
        bytes: new Uint8Array([1]),
      }),
    )
    expect(extra.status).toBe(429)
    expect(attachmentRows()).toBe(0)

    // Another user is not affected.
    const other = await handleUploadRequest(
      upload({
        cookie: w.cookies.owner,
        boardId: w.board.id,
        name: 'b.bin',
        type: '',
        bytes: new Uint8Array([2]),
      }),
    )
    expect(other.status).toBe(201)

    stalled[0].abort()
    expect((await running[0]).status).toBe(400)
    const again = await handleUploadRequest(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        name: 'c.bin',
        type: '',
        bytes: new Uint8Array([3]),
      }),
    )
    expect(again.status).toBe(201)

    stalled[1].abort()
    await running[1]
  })
})

describe('A client that drops the connection mid-body (S-8)', () => {
  it('gets 400, not a server error', async () => {
    const w = await world()
    const s = stalledUpload(w.cookies.editor, w.board.id)
    const pending = handleUploadRequest(s.request)
    await new Promise((resolve) => setTimeout(resolve, 50))
    s.abort()
    expect((await pending).status).toBe(400)
  })
})

describe('an upload in progress when the role changes', () => {
  it.each([
    ['is demoted to viewer', 'UPDATE "ProjectMember" SET "role" = \'VIEWER\' WHERE "userId" = ?'],
    ['is removed from the project', 'DELETE FROM "ProjectMember" WHERE "userId" = ?'],
  ])('stores nothing when the editor %s', async (_name, change) => {
    const w = await world()
    let changed = false
    const request = await withSlowBody(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        name: 'a.png',
        type: 'image/png',
        bytes: PNG,
      }),
      () => {
        db.prepare(change).run(w.editor.id)
        changed = true
      },
    )

    const res = await handleUploadRequest(request)

    expect(changed).toBe(true)
    expect(res.status).toBe(403)
    expect(attachmentRows()).toBe(0)
  })
})

describe('an upload in progress when the session is ended', () => {
  it('stores nothing', async () => {
    const w = await world()
    const request = await withSlowBody(
      upload({
        cookie: w.cookies.editor,
        boardId: w.board.id,
        name: 'a.png',
        type: 'image/png',
        bytes: PNG,
      }),
      () => {
        db.prepare('DELETE FROM "Session" WHERE "userId" = ?').run(w.editor.id)
      },
    )

    const res = await handleUploadRequest(request)

    expect(res.status).toBe(401)
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM "IssueAttachment"').get(),
    ).toEqual({ n: 0 })
  })
})
