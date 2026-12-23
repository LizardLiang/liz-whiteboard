// @vitest-environment node
// src/routes/api/issue-boards.test.ts
// Unit tests for /api/issue-boards, the JWT route the MCP server uses to manage
// issue boards, issues, states and labels. Calls the real exported handler
// against the in-memory test DB, with tokens minted the way /api/collab-token
// mints them (same shape as canvas-boards.test.ts).

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import { SignJWT } from 'jose'
import {
  _resetIpRateLimitForTests,
  checkIpRateLimit,
  checkUserRateLimit,
  handleIssueBoardRequest,
} from './issue-boards'
import { _resetKeyPairForTests, getSigningKeyPair } from '@/lib/oauth/keys'
import { createIssueBoard } from '@/data/issue-board'
import { createIssue } from '@/data/issue'
import { createFolder } from '@/data/folder'
import { upsertProjectMember } from '@/data/permission'
import { db } from '@/db'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'

const TEST_COLLAB_URI = 'http://localhost:3010'
const TEST_ISSUER = 'http://localhost:3000'
const MCP_RESOURCE_URI = 'http://localhost:3011/mcp'

vi.stubEnv('COLLAB_RESOURCE_URI', TEST_COLLAB_URI)
vi.stubEnv('OAUTH_ISSUER', TEST_ISSUER)

async function mintCollabToken(
  sub: string,
  opts: { audience?: string; ttlSeconds?: number } = {},
): Promise<string> {
  const { kid, privateKey } = await getSigningKeyPair()
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({ sub, token_use: 'collab' })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer(TEST_ISSUER)
    .setAudience(opts.audience ?? TEST_COLLAB_URI)
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + (opts.ttlSeconds ?? 120))
    .sign(privateKey)
}

function post(body: unknown, token?: string): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  return new Request('http://localhost:3000/api/issue-boards', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

async function call(body: unknown, userId: string) {
  const resp = await handleIssueBoardRequest(
    post(body, await mintCollabToken(userId)),
  )
  return { status: resp.status, json: await resp.json() }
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
  const board = await createIssueBoard({
    name: 'Sippos ERP',
    projectId: project.id,
  })
  return { owner, editor, viewer, stranger, project, board }
}

beforeAll(() => {
  _resetKeyPairForTests()
})

beforeEach(() => {
  resetDb()
  _resetIpRateLimitForTests()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.stubEnv('COLLAB_RESOURCE_URI', TEST_COLLAB_URI)
  vi.stubEnv('OAUTH_ISSUER', TEST_ISSUER)
})

describe('Agents manage issues over MCP: authentication', () => {
  it('returns 401 without an Authorization header', async () => {
    const { board } = await setup()
    const resp = await handleIssueBoardRequest(
      post({ op: 'state_list', boardId: board.id }),
    )
    expect(resp.status).toBe(401)
    expect((await resp.json()).error).toBe('invalid_token')
  })

  it('returns 401 for a JWT minted for the MCP resource audience', async () => {
    const { owner, board } = await setup()
    const token = await mintCollabToken(owner.id, {
      audience: MCP_RESOURCE_URI,
    })
    const resp = await handleIssueBoardRequest(
      post({ op: 'state_list', boardId: board.id }, token),
    )
    expect(resp.status).toBe(401)
  })

  it('returns 401 for an expired token', async () => {
    const { owner, board } = await setup()
    const token = await mintCollabToken(owner.id, { ttlSeconds: -60 })
    const resp = await handleIssueBoardRequest(
      post({ op: 'state_list', boardId: board.id }, token),
    )
    expect(resp.status).toBe(401)
  })

  it('returns 400 for an unknown op and for a bad uuid', async () => {
    const { owner } = await setup()
    expect((await call({ op: 'nope' }, owner.id)).status).toBe(400)
    expect(
      (await call({ op: 'state_list', boardId: 'not-a-uuid' }, owner.id))
        .status,
    ).toBe(400)
  })
})

describe('Agents manage issues over MCP: roles', () => {
  it('lets a VIEWER read boards, issues, states and labels', async () => {
    const { viewer, project, board } = await setup()
    expect(
      (await call({ op: 'board_list', projectId: project.id }, viewer.id))
        .status,
    ).toBe(200)
    expect(
      (await call({ op: 'state_list', boardId: board.id }, viewer.id)).status,
    ).toBe(200)
    expect(
      (await call({ op: 'label_list', boardId: board.id }, viewer.id)).status,
    ).toBe(200)
    expect(
      (await call({ op: 'issue_list', boardId: board.id }, viewer.id)).status,
    ).toBe(200)
  })

  it('refuses a VIEWER every write with 403 and changes nothing', async () => {
    const { viewer, project, board } = await setup()
    const writes = [
      { op: 'board_create', projectId: project.id, name: 'X' },
      { op: 'board_update', boardId: board.id, name: 'X' },
      { op: 'issue_add', boardId: board.id, title: 'X' },
      { op: 'state_create', boardId: board.id, label: 'X' },
      { op: 'label_create', boardId: board.id, name: 'X' },
    ]
    for (const body of writes) {
      expect((await call(body, viewer.id)).status, body.op).toBe(403)
    }
    const count = db.prepare('SELECT COUNT(*) AS n FROM "Issue"').get() as {
      n: number
    }
    expect(Number(count.n)).toBe(0)
  })

  it('refuses a user outside the project on reads and writes', async () => {
    const { stranger, project, board } = await setup()
    expect(
      (await call({ op: 'board_list', projectId: project.id }, stranger.id))
        .status,
    ).toBe(403)
    expect(
      (await call({ op: 'issue_list', boardId: board.id }, stranger.id)).status,
    ).toBe(403)
    expect(
      (
        await call(
          { op: 'issue_add', boardId: board.id, title: 'X' },
          stranger.id,
        )
      ).status,
    ).toBe(403)
  })

  it('does not let a stranger probe a code or a title', async () => {
    const { owner, stranger, project, board } = await setup()
    const issue = await createIssue(
      { boardId: board.id, title: 'Secret' },
      owner.id,
    )
    const byCode = await call(
      { op: 'issue_get', code: 'SIP-01', projectId: project.id },
      stranger.id,
    )
    expect(byCode.status).toBe(403)
    const del = await call(
      { op: 'issue_delete', issueId: issue.id, confirmTitle: 'wrong' },
      stranger.id,
    )
    expect(del.status).toBe(403)
    expect(JSON.stringify(del.json)).not.toContain('Secret')
  })

  it('answers an unknown id exactly like an id the caller cannot reach', async () => {
    const { owner, stranger, board } = await setup()
    const issue = await createIssue({ boardId: board.id, title: 'A' }, owner.id)
    const missing = '00000000-0000-4000-8000-000000000000'
    const ops = (id: string, issueId: string) => [
      { op: 'issue_list', boardId: id },
      { op: 'issue_get', issueId },
      { op: 'state_list', boardId: id },
      { op: 'label_list', boardId: id },
      { op: 'state_update', stateId: id, label: 'X' },
      { op: 'state_delete', stateId: id },
      { op: 'label_update', labelId: id, name: 'X' },
      { op: 'label_delete', labelId: id },
    ]
    const hidden = await Promise.all(
      ops(board.id, issue.id).map((body) => call(body, stranger.id)),
    )
    const absent = await Promise.all(
      ops(missing, missing).map((body) => call(body, stranger.id)),
    )
    for (const [index, res] of absent.entries()) {
      expect(res.status, JSON.stringify(ops(missing, missing)[index])).toBe(403)
      expect(res.json.error).toBe('FORBIDDEN')
      // Same body for an id that does not exist and one the caller may not see.
      expect(res.json).toEqual(hidden[index].json)
    }
    const owned = await call({ op: 'issue_get', issueId: missing }, owner.id)
    expect(owned.status).toBe(403)
  })

  it('rejects a request body over 256 KB without parsing it', async () => {
    const { editor } = await setup()
    const token = await mintCollabToken(editor.id)
    const big = JSON.stringify({
      op: 'board_list',
      projectId: 'x'.repeat(300 * 1024),
    })
    const res = await handleIssueBoardRequest(
      new Request('http://localhost:3000/api/issue-boards', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: big,
      }),
    )
    expect(res.status).toBe(413)
  })

  it('refuses a confirmName or confirmTitle past its field limit', async () => {
    const { editor, board } = await setup()
    const name = await call(
      { op: 'board_delete', boardId: board.id, confirmName: 'n'.repeat(256) },
      editor.id,
    )
    expect(name.status).toBe(400)
    const title = await call(
      {
        op: 'issue_delete',
        issueId: '00000000-0000-4000-8000-000000000001',
        confirmTitle: 't'.repeat(501),
      },
      editor.id,
    )
    expect(title.status).toBe(400)
  })
})

describe('Agents cannot grow a board without bound', () => {
  it('refuses a label past the per-board cap, including an auto-created one', async () => {
    const { editor, board } = await setup()
    const { MAX_LABELS_PER_BOARD } = await import('@/data/issue-label')
    const now = Date.now()
    for (let i = 0; i < MAX_LABELS_PER_BOARD; i++) {
      db.prepare(
        'INSERT INTO "IssueLabel" ("id","boardId","name","color","createdAt") VALUES (?,?,?,?,?)',
      ).run(crypto.randomUUID(), board.id, `l${i}`, 'blue', now)
    }
    const direct = await call(
      { op: 'label_create', boardId: board.id, name: 'one-too-many' },
      editor.id,
    )
    expect(direct.status).toBe(400)
    expect(direct.json.message).toMatch(/already has 200 labels/)

    const viaIssue = await call(
      {
        op: 'issue_add',
        boardId: board.id,
        title: 'T',
        labels: ['brand-new-label'],
      },
      editor.id,
    )
    expect(viaIssue.status).toBe(400)
    expect(viaIssue.json.message).toMatch(/already has 200 labels/)

    const existing = await call(
      { op: 'issue_add', boardId: board.id, title: 'T', labels: ['l1'] },
      editor.id,
    )
    expect(existing.status).toBe(200)
  })

  it('refuses a state past the per-board cap', async () => {
    const { editor, board } = await setup()
    const { MAX_STATES_PER_BOARD } = await import('@/data/issue-state')
    const have = (
      db
        .prepare('SELECT COUNT(*) AS n FROM "IssueState" WHERE "boardId" = ?')
        .get(board.id) as { n: number }
    ).n
    for (let i = have; i < MAX_STATES_PER_BOARD; i++) {
      db.prepare(
        'INSERT INTO "IssueState" ("id","boardId","label","color","position","isDefault","isCompleted","createdAt") VALUES (?,?,?,?,?,0,0,?)',
      ).run(crypto.randomUUID(), board.id, `s${i}`, 'blue', i, Date.now())
    }
    const res = await call(
      { op: 'state_create', boardId: board.id, label: 'one-too-many' },
      editor.id,
    )
    expect(res.status).toBe(400)
    expect(res.json.message).toMatch(/already has 200 states/)
  })
})
describe('Agents manage issues over MCP: boards and issues', () => {
  it('creates a board with a typed key, or prefills one from the name', async () => {
    const { editor, project } = await setup()
    const typed = await call(
      { op: 'board_create', projectId: project.id, name: 'Other', key: 'abc' },
      editor.id,
    )
    expect(typed.json.board.key).toBe('ABC')
    const prefilled = await call(
      { op: 'board_create', projectId: project.id, name: 'Zebra plans' },
      editor.id,
    )
    expect(prefilled.json.board.key).toBe('ZEB')
    const clash = await call(
      { op: 'board_create', projectId: project.id, name: 'Dup', key: 'SIP' },
      editor.id,
    )
    expect(clash.status).toBe(400)
    expect(clash.json.message).toContain('Key SIP is already used')
  })

  it('pushes issue:changed for a real update but not for a no-op update', async () => {
    const { editor, owner, board } = await setup()
    const made = await createIssue(
      { boardId: board.id, title: 'One', priority: 2 },
      owner.id,
    )
    const emitted: Array<string> = []
    ;(globalThis as { __lizSocketIO?: unknown }).__lizSocketIO = {
      of: () => ({
        to: () => ({ emit: (event: string) => emitted.push(event) }),
      }),
    }
    try {
      const noop = await call(
        { op: 'issue_update', issueId: made.id, title: 'One', priority: 2 },
        editor.id,
      )
      expect(noop.status).toBe(200)
      expect(emitted).toEqual([])
      const real = await call(
        { op: 'issue_update', issueId: made.id, title: 'Two' },
        editor.id,
      )
      expect(real.status).toBe(200)
      expect(emitted).toEqual(['issue:changed'])
      emitted.length = 0
      const already = await call(
        { op: 'issue_complete', issueId: made.id },
        editor.id,
      )
      expect(already.status).toBe(200)
      expect(emitted).toEqual(['issue:changed'])
      emitted.length = 0
      await call({ op: 'issue_complete', issueId: made.id }, editor.id)
      expect(emitted).toEqual([])
    } finally {
      delete (globalThis as { __lizSocketIO?: unknown }).__lizSocketIO
    }
  })

  it('moves a board to the root when board_update passes folderId null', async () => {
    const { editor, project, board } = await setup()
    const folder = await createFolder({ projectId: project.id, name: 'F' })
    const moved = await call(
      { op: 'board_update', boardId: board.id, folderId: folder.id },
      editor.id,
    )
    expect(moved.json.board.folderId).toBe(folder.id)
    const root = await call(
      { op: 'board_update', boardId: board.id, folderId: null },
      editor.id,
    )
    expect(root.status).toBe(200)
    expect(root.json.board.folderId).toBeNull()
  })

  it('adds an issue as source ai, shows SIP-01 (uuid), and resolves labels by name', async () => {
    const { editor, board } = await setup()
    const res = await call(
      {
        op: 'issue_add',
        boardId: board.id,
        title: 'Fix login',
        notes: 'steps',
        priority: 2,
        state: 'processing',
        labels: ['bug'],
        sourceLabel: 'Claude Code',
      },
      editor.id,
    )
    expect(res.status).toBe(200)
    const issue = res.json.issue
    expect(issue.code).toBe('SIP-01')
    expect(issue.ref).toBe(`SIP-01 (${issue.id})`)
    expect(issue.source).toBe('ai')
    expect(issue.sourceLabel).toBe('Claude Code')
    expect(issue.state.label).toBe('Processing')
    expect(issue.labels.map((l: { name: string }) => l.name)).toEqual(['bug'])
  })

  it('addresses one issue by uuid or by code, ignoring case and zero padding', async () => {
    const { editor, owner, project, board } = await setup()
    const made = await createIssue(
      { boardId: board.id, title: 'One' },
      owner.id,
    )
    for (const sel of [
      { issueId: made.id },
      { code: 'SIP-01', boardId: board.id },
      { code: 'sip-1', projectId: project.id },
      { code: 'SIP-001', boardId: board.id },
    ]) {
      const res = await call({ op: 'issue_get', ...sel }, editor.id)
      expect(res.status, JSON.stringify(sel)).toBe(200)
      expect(res.json.issue.id).toBe(made.id)
    }
    expect(
      (
        await call(
          { op: 'issue_get', code: 'SIP-09', boardId: board.id },
          editor.id,
        )
      ).status,
    ).toBe(404)
    expect((await call({ op: 'issue_get' }, editor.id)).status).toBe(400)
    expect(
      (await call({ op: 'issue_get', code: 'SIP-01' }, editor.id)).status,
    ).toBe(400)
  })

  it('renders codes at the board width and follows a key rename', async () => {
    const { editor, owner, board } = await setup()
    db.prepare('UPDATE "IssueBoard" SET "nextNumber" = 100 WHERE "id" = ?').run(
      board.id,
    )
    const made = await createIssue(
      { boardId: board.id, title: 'Late' },
      owner.id,
    )
    expect(
      (await call({ op: 'issue_get', issueId: made.id }, editor.id)).json.issue
        .code,
    ).toBe('SIP-100')
    await call({ op: 'board_update', boardId: board.id, key: 'erp' }, editor.id)
    const after = await call({ op: 'issue_get', issueId: made.id }, editor.id)
    expect(after.json.issue.ref).toBe(`ERP-100 (${made.id})`)
  })

  it('lists with filters and updates, completes and deletes through a code', async () => {
    const { editor, owner, board } = await setup()
    const a = await createIssue({ boardId: board.id, title: 'A' }, owner.id)
    await createIssue({ boardId: board.id, title: 'B' }, owner.id)

    const upd = await call(
      { op: 'issue_update', code: 'SIP-02', boardId: board.id, priority: 4 },
      editor.id,
    )
    expect(upd.json.issue.priority).toBe(4)
    expect(upd.json.issue.revision).toBe(1)

    const done = await call({ op: 'issue_complete', issueId: a.id }, editor.id)
    expect(done.json.issue.state.isCompleted).toBe(true)

    const active = await call(
      { op: 'issue_list', boardId: board.id, tab: 'active' },
      editor.id,
    )
    expect(active.json.issues.map((i: { code: string }) => i.code)).toEqual([
      'SIP-02',
    ])

    const wrong = await call(
      { op: 'issue_delete', issueId: a.id, confirmTitle: 'nope' },
      editor.id,
    )
    expect(wrong.status).toBe(400)
    const gone = await call(
      { op: 'issue_delete', issueId: a.id, confirmTitle: 'A' },
      editor.id,
    )
    expect(gone.status).toBe(200)
    expect(
      (await call({ op: 'issue_get', issueId: a.id }, editor.id)).status,
    ).toBe(403)
  })

  it('refuses an update that names no field and a stale expectedRevision', async () => {
    const { editor, owner, board } = await setup()
    const a = await createIssue({ boardId: board.id, title: 'A' }, owner.id)
    expect(
      (await call({ op: 'issue_update', issueId: a.id }, editor.id)).status,
    ).toBe(400)
    await call({ op: 'issue_update', issueId: a.id, title: 'A2' }, editor.id)
    const stale = await call(
      { op: 'issue_update', issueId: a.id, title: 'A3', expectedRevision: 0 },
      editor.id,
    )
    expect(stale.status).toBe(409)
    expect(stale.json.currentRevision).toBe(1)
  })

  it('does not let one board address an issue of another project', async () => {
    const { editor, owner } = await setup()
    const otherProject = makeProject({ ownerId: owner.id })
    const otherBoard = await createIssueBoard({
      name: 'Sippos ERP',
      projectId: otherProject.id,
    })
    const secret = await createIssue(
      { boardId: otherBoard.id, title: 'Elsewhere' },
      owner.id,
    )
    const res = await call({ op: 'issue_get', issueId: secret.id }, editor.id)
    expect(res.status).toBe(403)
  })
})

describe('Agents manage issues over MCP: states and labels', () => {
  it('deletes a state with issues only when given a reassign target', async () => {
    const { editor, owner, board } = await setup()
    const states = (
      await call({ op: 'state_list', boardId: board.id }, editor.id)
    ).json.states as Array<{ id: string; label: string }>
    const processing = states.find((s) => s.label === 'Processing')!
    const todo = states.find((s) => s.label === 'Todo')!
    await createIssue(
      { boardId: board.id, title: 'A', stateId: processing.id },
      owner.id,
    )
    const refused = await call(
      { op: 'state_delete', stateId: processing.id },
      editor.id,
    )
    expect(refused.status).toBe(400)
    const ok = await call(
      { op: 'state_delete', stateId: processing.id, reassignTo: todo.id },
      editor.id,
    )
    expect(ok.json.reassigned).toBe(1)
  })

  it('creates, renames and deletes a label; deleting one in use needs reassignTo or force', async () => {
    const { editor, board } = await setup()
    const made = await call(
      { op: 'label_create', boardId: board.id, name: 'bug' },
      editor.id,
    )
    const labelId = made.json.label.id as string
    await call({ op: 'label_update', labelId, name: 'defect' }, editor.id)
    await call(
      { op: 'issue_add', boardId: board.id, title: 'A', labels: ['defect'] },
      editor.id,
    )
    const refused = await call({ op: 'label_delete', labelId }, editor.id)
    expect(refused.status).toBe(400)
    const forced = await call(
      { op: 'label_delete', labelId, force: true },
      editor.id,
    )
    expect(forced.json.affected).toBe(1)
  })

  it('deletes a board only with the exact name', async () => {
    const { editor, board } = await setup()
    const wrong = await call(
      { op: 'board_delete', boardId: board.id, confirmName: 'sippos erp' },
      editor.id,
    )
    expect(wrong.status).toBe(400)
    const ok = await call(
      { op: 'board_delete', boardId: board.id, confirmName: 'Sippos ERP' },
      editor.id,
    )
    expect(ok.status).toBe(200)
  })
})

describe('Agents manage issues over MCP: rate limits', () => {
  it('blocks the 601st failed credential from one IP with 429 and Retry-After, and no valid one', async () => {
    const { owner, board } = await setup()
    const token = await mintCollabToken(owner.id)
    for (let i = 0; i < 601; i++) checkIpRateLimit('unknown')
    const resp = await handleIssueBoardRequest(
      post({ op: 'state_list', boardId: board.id }),
    )
    expect(resp.status).toBe(429)
    expect(resp.headers.get('Retry-After')).toBe('60')
    const valid = await handleIssueBoardRequest(
      post({ op: 'state_list', boardId: board.id }, token),
    )
    expect(valid.status).toBe(200)
  })

  it('blocks a subject past 120 requests but still serves another on the same IP', async () => {
    const { owner, editor, board } = await setup()
    for (let i = 0; i < 120; i++) checkUserRateLimit(owner.id)
    const limited = await call(
      { op: 'state_list', boardId: board.id },
      owner.id,
    )
    expect(limited.status).toBe(429)
    const other = await call({ op: 'state_list', boardId: board.id }, editor.id)
    expect(other.status).toBe(200)
  })
})

describe('Agents manage issues over MCP: boards they create', () => {
  it('have English state names even when the request asks for zh-TW, so "Todo" and "Done" resolve', async () => {
    const { owner, project } = await setup()
    const send = async (body: unknown) => {
      const request = post(body, await mintCollabToken(owner.id))
      request.headers.set('accept-language', 'zh-TW')
      request.headers.set('cookie', 'locale=zh-TW')
      const resp = await handleIssueBoardRequest(request)
      return { status: resp.status, json: await resp.json() }
    }
    const created = await send({
      op: 'board_create',
      projectId: project.id,
      name: 'Agent board',
    })
    const boardId = created.json.board.id
    const states = await send({ op: 'state_list', boardId })
    expect(states.json.states.map((s: { label: string }) => s.label)).toEqual([
      'Backlog',
      'Todo',
      'Processing',
      'Testing',
      'Done',
      'Deprecated',
    ])
    for (const state of ['Todo', 'Done']) {
      const added = await send({
        op: 'issue_add',
        boardId,
        title: state,
        state,
      })
      expect(added.status).toBe(200)
      expect(added.json.issue.state.label).toBe(state)
    }
  })
})
