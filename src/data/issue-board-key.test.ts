// src/data/issue-board-key.test.ts
// Board keys: set at create (prefilled from the name), unique per project,
// editable, resolvable to an issue, and backfilled on a database that predates
// them. Scenario titles follow the "Issues show a board-key code" requirement.

import { beforeEach, describe, expect, it } from 'vitest'
import {
  createIssueBoard,
  listIssueBoardKeys,
  updateIssueBoard,
} from './issue-board'
import { createIssue, findIssueByCode } from './issue'
import { db, ensureIssueBoardKeyColumn, genId, nowMs } from '@/db'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'
import { issueCodeFormatter } from '@/lib/issue-board/issue-key'

beforeEach(() => resetDb())

function project() {
  return makeProject({ ownerId: makeUser().id })
}

describe('Issues show a board-key code: Two-digit codes', () => {
  it('prefills the key from the name and numbers the first issue 1 (SIP-01)', async () => {
    const p = project()
    const board = await createIssueBoard({ name: 'Sippos', projectId: p.id })
    expect(board.key).toBe('SIP')
    const issue = await createIssue({ boardId: board.id, title: 'First' }, null)
    expect(issue.number).toBe(1)
    const codeOf = issueCodeFormatter({
      key: board.key,
      nextNumber: board.nextNumber + 1,
    })
    expect(codeOf(issue.number)).toBe('SIP-01')
    // The issue is identified by its uuid, not by the number.
    expect(issue.id).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('stores a typed key uppercased', async () => {
    const p = project()
    const board = await createIssueBoard({
      name: 'Sippos ERP',
      projectId: p.id,
      key: 'erp',
    })
    expect(board.key).toBe('ERP')
  })

  it('refuses a malformed key', async () => {
    const p = project()
    await expect(
      createIssueBoard({ name: 'B', projectId: p.id, key: '1X' }),
    ).rejects.toThrow()
    await expect(
      createIssueBoard({ name: 'B', projectId: p.id, key: 'TOOLONG' }),
    ).rejects.toThrow()
  })
})

describe('Issues show a board-key code: Key clash in a project', () => {
  it('refuses a key another board of the project holds, naming that board', async () => {
    const p = project()
    await createIssueBoard({ name: 'Sippos ERP', projectId: p.id, key: 'ERP' })
    await expect(
      createIssueBoard({ name: 'Other', projectId: p.id, key: 'erp' }),
    ).rejects.toThrow('Key ERP is already used by board Sippos ERP')
    const count = db
      .prepare('SELECT COUNT(*) AS n FROM "IssueBoard" WHERE "projectId" = ?')
      .get(p.id) as { n: number }
    expect(count.n).toBe(1)
  })

  it('refuses renaming a key onto one the project already uses', async () => {
    const p = project()
    await createIssueBoard({ name: 'Alpha', projectId: p.id, key: 'ALP' })
    const second = await createIssueBoard({
      name: 'Beta',
      projectId: p.id,
      key: 'BET',
    })
    await expect(updateIssueBoard(second.id, { key: 'ALP' })).rejects.toThrow(
      'Key ALP is already used by board Alpha',
    )
    const after = db
      .prepare('SELECT "key" FROM "IssueBoard" WHERE "id" = ?')
      .get(second.id) as { key: string }
    expect(after.key).toBe('BET')
  })

  it('allows the same key in another project', async () => {
    const a = project()
    const b = project()
    await createIssueBoard({ name: 'One', projectId: a.id, key: 'ERP' })
    const other = await createIssueBoard({
      name: 'Two',
      projectId: b.id,
      key: 'ERP',
    })
    expect(other.key).toBe('ERP')
  })

  it('suffixes the prefill when the name-derived key is taken', async () => {
    const p = project()
    const first = await createIssueBoard({ name: 'Sippos', projectId: p.id })
    const second = await createIssueBoard({ name: 'Sippos', projectId: p.id })
    const third = await createIssueBoard({ name: 'Sippos', projectId: p.id })
    expect([first.key, second.key, third.key]).toEqual(['SIP', 'SIP2', 'SIP3'])
  })

  it('lists the keys of a project with the board holding each', async () => {
    const p = project()
    await createIssueBoard({ name: 'Alpha', projectId: p.id, key: 'ALP' })
    expect(await listIssueBoardKeys(p.id)).toEqual([
      { key: 'ALP', name: 'Alpha' },
    ])
  })
})

describe('Issues show a board-key code: Key rename keeps links', () => {
  it('changes the key without touching issue ids or numbers', async () => {
    const p = project()
    const board = await createIssueBoard({
      name: 'Sippos',
      projectId: p.id,
      key: 'SIP',
    })
    const issue = await createIssue({ boardId: board.id, title: 'First' }, null)
    const renamed = await updateIssueBoard(board.id, { key: 'erp' })
    expect(renamed.key).toBe('ERP')
    const row = db
      .prepare('SELECT "id", "number" FROM "Issue" WHERE "boardId" = ?')
      .get(board.id) as { id: string; number: number }
    expect(row).toEqual({ id: issue.id, number: 1 })
    expect(
      issueCodeFormatter({ key: renamed.key, nextNumber: renamed.nextNumber })(
        1,
      ),
    ).toBe('ERP-01')
  })

  it('keeps the key when the same key is saved again', async () => {
    const p = project()
    const board = await createIssueBoard({
      name: 'Sippos',
      projectId: p.id,
      key: 'SIP',
    })
    await expect(
      updateIssueBoard(board.id, { key: 'SIP' }),
    ).resolves.toMatchObject({ key: 'SIP' })
  })
})

describe('Issues show a board-key code: findIssueByCode', () => {
  it('finds an issue by code with or without padding, in any case', async () => {
    const p = project()
    const board = await createIssueBoard({
      name: 'Sippos',
      projectId: p.id,
      key: 'SIP',
    })
    const issue = await createIssue({ boardId: board.id, title: 'First' }, null)
    for (const code of ['SIP-01', 'sip-1', 'SIP-001']) {
      expect((await findIssueByCode(p.id, code))?.id).toBe(issue.id)
    }
  })

  it('does not cross projects, and misses an unknown number or key', async () => {
    const a = project()
    const b = project()
    const board = await createIssueBoard({
      name: 'Sippos',
      projectId: a.id,
      key: 'SIP',
    })
    await createIssue({ boardId: board.id, title: 'First' }, null)
    expect(await findIssueByCode(b.id, 'SIP-01')).toBeNull()
    expect(await findIssueByCode(a.id, 'SIP-02')).toBeNull()
    expect(await findIssueByCode(a.id, 'ERP-01')).toBeNull()
    expect(await findIssueByCode(a.id, 'nonsense')).toBeNull()
  })
})

describe('Issues show a board-key code: boards that predate keys', () => {
  function rigPreKeyTable(): void {
    db.exec('DROP INDEX IF EXISTS "IssueBoard_projectId_key_key"')
    db.exec('ALTER TABLE "IssueBoard" DROP COLUMN "key"')
  }

  function insertOldBoard(projectId: string, name: string, createdAt: number) {
    const id = genId()
    db.prepare(
      'INSERT INTO "IssueBoard" ("id","name","projectId","folderId","nextNumber","createdAt","updatedAt") VALUES (?,?,?,?,?,?,?)',
    ).run(id, name, projectId, null, 1, createdAt, nowMs())
    return id
  }

  const keyOf = (id: string) =>
    (
      db.prepare('SELECT "key" FROM "IssueBoard" WHERE "id" = ?').get(id) as {
        key: string
      }
    ).key

  it('adds the column, gives each board its prefill key, and makes keys unique per project', () => {
    const p = project()
    const q = project()
    rigPreKeyTable()
    const first = insertOldBoard(p.id, 'Sippos', 1000)
    const second = insertOldBoard(p.id, 'Sippos', 2000)
    const third = insertOldBoard(p.id, 'Sippos', 3000)
    const otherProject = insertOldBoard(q.id, 'Sippos', 1000)

    ensureIssueBoardKeyColumn(db)

    expect([first, second, third].map(keyOf)).toEqual(['SIP', 'SIP2', 'SIP3'])
    expect(keyOf(otherProject)).toBe('SIP')
    // The unique index is now enforced.
    expect(() =>
      db
        .prepare('UPDATE "IssueBoard" SET "key" = ? WHERE "id" = ?')
        .run('SIP', second),
    ).toThrow()
  })

  it('is a no-op on a second run', () => {
    const p = project()
    rigPreKeyTable()
    const id = insertOldBoard(p.id, 'Sippos', 1000)
    ensureIssueBoardKeyColumn(db)
    ensureIssueBoardKeyColumn(db)
    expect(keyOf(id)).toBe('SIP')
  })
})
