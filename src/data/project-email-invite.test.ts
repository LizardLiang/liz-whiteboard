// src/data/project-email-invite.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  EMAIL_INVITE_PENDING_MAX,
  EMAIL_INVITE_TTL_MS,
  claimEmailInvite,
  classifyEmailInvite,
  createEmailInvite,
  deleteEmailInviteSendsOlderThan,
  deleteEmailInvitesExpiredBefore,
  findEmailInviteByTokenHash,
  findPendingEmailInvites,
  releaseEmailInvite,
  revokeEmailInvite,
  tryCreateEmailInvite,
} from './project-email-invite'
import { db } from '@/db'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'

let projectId: string
let adminId: string

beforeEach(() => {
  resetDb()
  adminId = makeUser().id
  projectId = makeProject({ ownerId: adminId }).id
})

const create = (tokenHash: string, email = 'a@example.com') =>
  createEmailInvite({
    projectId,
    email,
    role: 'EDITOR',
    tokenHash,
    invitedByUserId: adminId,
  })

describe('createEmailInvite', () => {
  it('stores a hashed, 7 day, pending row', () => {
    const row = create('h1')
    expect(row.tokenHash).toBe('h1')
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(
      EMAIL_INVITE_TTL_MS,
    )
    expect(classifyEmailInvite(row)).toBe('valid')
  })

  it('a re-invite of the same (project, email) voids the older pending row', () => {
    create('old')
    create('new')
    expect(classifyEmailInvite(findEmailInviteByTokenHash('old')!)).toBe(
      'revoked',
    )
    expect(classifyEmailInvite(findEmailInviteByTokenHash('new')!)).toBe(
      'valid',
    )
  })

  it('leaves invites of other emails alone', () => {
    create('a')
    create('b', 'b@example.com')
    expect(findPendingEmailInvites(projectId)).toHaveLength(2)
  })
})

describe('claim, revoke and expiry', () => {
  it('claim succeeds once', () => {
    const row = create('c')
    expect(claimEmailInvite(row.id)).toBe(true)
    expect(claimEmailInvite(row.id)).toBe(false)
    expect(classifyEmailInvite(findEmailInviteByTokenHash('c')!)).toBe('used')
  })

  it('release makes a claimed row claimable again', () => {
    const row = create('r')
    claimEmailInvite(row.id)
    releaseEmailInvite(row.id)
    expect(claimEmailInvite(row.id)).toBe(true)
  })

  it('claim refuses a revoked or expired row', () => {
    const a = create('rev')
    expect(revokeEmailInvite(projectId, a.id)).toBe(true)
    expect(revokeEmailInvite(projectId, a.id)).toBe(false)
    expect(claimEmailInvite(a.id)).toBe(false)
    const b = create('exp', 'b@example.com')
    db.prepare(
      'UPDATE "ProjectEmailInvite" SET "expiresAt" = 1 WHERE "id" = ?',
    ).run(b.id)
    expect(claimEmailInvite(b.id)).toBe(false)
    expect(classifyEmailInvite(findEmailInviteByTokenHash('exp')!)).toBe(
      'expired',
    )
  })

  it('revoke is scoped to the project', () => {
    const row = create('s')
    const other = makeProject({ ownerId: adminId }).id
    expect(revokeEmailInvite(other, row.id)).toBe(false)
  })

  it('pending list hides accepted, revoked and expired rows', () => {
    const a = create('p1', 'a@example.com')
    const b = create('p2', 'b@example.com')
    create('p3', 'c@example.com')
    claimEmailInvite(a.id)
    revokeEmailInvite(projectId, b.id)
    expect(findPendingEmailInvites(projectId).map((r) => r.email)).toEqual([
      'c@example.com',
    ])
  })

  it('the sweep deletes rows expired longer than the age', () => {
    const row = create('old')
    db.prepare(
      'UPDATE "ProjectEmailInvite" SET "expiresAt" = 1 WHERE "id" = ?',
    ).run(row.id)
    expect(deleteEmailInvitesExpiredBefore(1000)).toBe(1)
    expect(findEmailInviteByTokenHash('old')).toBeNull()
  })

  it('deleting the project cascades', () => {
    create('z')
    db.exec('PRAGMA foreign_keys = ON;')
    db.prepare('DELETE FROM "Project" WHERE "id" = ?').run(projectId)
    expect(findEmailInviteByTokenHash('z')).toBeNull()
  })
})

describe('send log', () => {
  const sends = () =>
    Number(
      (
        db.prepare('SELECT count(*) AS c FROM "EmailInviteSend"').get() as {
          c: number
        }
      ).c,
    )

  it('one row per invite stored, and it survives a project delete', () => {
    create('l1')
    create('l2', 'b@example.com')
    expect(sends()).toBe(2)
    db.exec('PRAGMA foreign_keys = ON;')
    db.prepare('DELETE FROM "Project" WHERE "id" = ?').run(projectId)
    expect(findEmailInviteByTokenHash('l1')).toBeNull()
    expect(sends()).toBe(2)
  })

  it('the sweep deletes log rows older than the age and keeps newer ones', () => {
    create('l3')
    create('l4', 'b@example.com')
    db.prepare(
      'UPDATE "EmailInviteSend" SET "createdAt" = 1 WHERE "email" = ?',
    ).run('a@example.com')
    expect(deleteEmailInviteSendsOlderThan(60_000)).toBe(1)
    expect(sends()).toBe(1)
  })
})

describe('pending-invite cap', () => {
  const sends = () =>
    Number(
      (
        db.prepare('SELECT count(*) AS c FROM "EmailInviteSend"').get() as {
          c: number
        }
      ).c,
    )
  const tryCreate = (n: number) =>
    tryCreateEmailInvite({
      projectId,
      email: `cap${n}@example.com`,
      role: 'EDITOR',
      tokenHash: `cap-${n}`,
      invitedByUserId: adminId,
    })
  const fill = (count: number) => {
    const now = Date.now()
    const stmt = db.prepare(
      `INSERT INTO "ProjectEmailInvite"
       ("id","projectId","email","role","tokenHash","invitedByUserId","expiresAt","acceptedAt","revokedAt","createdAt")
       VALUES (?,?,?,?,?,?,?,NULL,NULL,?)`,
    )
    for (let i = 0; i < count; i++) {
      stmt.run(
        `fill-${i}`,
        projectId,
        `fill${i}@example.com`,
        'EDITOR',
        `fill-hash-${i}`,
        adminId,
        now + EMAIL_INVITE_TTL_MS,
        now - 60 * 60 * 1000,
      )
    }
  }

  it('refuses the insert at the cap and writes neither a row nor a log entry', () => {
    fill(EMAIL_INVITE_PENDING_MAX)
    expect(tryCreate(1)).toEqual({ status: 'pending_cap' })
    expect(findPendingEmailInvites(projectId)).toHaveLength(
      EMAIL_INVITE_PENDING_MAX,
    )
    expect(sends()).toBe(0)
  })

  it('accepts the invite that reaches the cap, then refuses the next', () => {
    fill(EMAIL_INVITE_PENDING_MAX - 1)
    expect(tryCreate(1).status).toBe('created')
    expect(tryCreate(2)).toEqual({ status: 'pending_cap' })
  })

  it('counts the cap inside the write transaction that inserts', () => {
    fill(EMAIL_INVITE_PENDING_MAX - 1)
    const events: Array<string> = []
    const realExec = db.exec.bind(db)
    const realPrepare = db.prepare.bind(db)
    vi.spyOn(db, 'exec').mockImplementation((sql: string) => {
      events.push(sql)
      return realExec(sql)
    })
    vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      events.push(sql)
      return realPrepare(sql)
    })
    try {
      expect(tryCreate(1).status).toBe('created')
    } finally {
      vi.restoreAllMocks()
    }
    const begin = events.indexOf('BEGIN IMMEDIATE')
    const count = events.findIndex(
      (e) => e.includes('count(*)') && e.includes('"ProjectEmailInvite"'),
    )
    const insert = events.findIndex((e) =>
      e.startsWith('INSERT INTO "ProjectEmailInvite"'),
    )
    const commit = events.indexOf('COMMIT')
    expect(begin).toBe(0)
    expect(count).toBeGreaterThan(begin)
    expect(insert).toBeGreaterThan(count)
    expect(commit).toBeGreaterThan(insert)
  })
})
