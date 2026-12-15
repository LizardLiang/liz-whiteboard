// @vitest-environment node
// src/lib/issue-attachments/http.test.ts
// Upload and download handlers against the real database, real sessions, real
// role checks and a throwaway attachments directory.

import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  DOWNLOAD_SECURITY_HEADERS,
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
  sweepIssueAttachments,
} from '@/data/issue-attachment'
import { db } from '@/db'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'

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
  form.set('boardId', opts.boardId)
  if (opts.issueId) form.set('issueId', opts.issueId)
  form.set(
    'file',
    new File([new Uint8Array(opts.bytes)], opts.name, { type: opts.type }),
  )
  return new Request('http://localhost/api/issue-attachments', {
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
