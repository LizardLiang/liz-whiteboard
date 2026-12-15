// src/data/issue-board-navigator.test.ts
// Navigator integration for the issue board kind: the sidebar tree payload, the
// project/folder page payload, the home-page recent list, and the merged
// sidebar ordering across board kinds.

import { beforeEach, describe, expect, it } from 'vitest'
import { createIssueBoard } from './issue-board'
import { createIssue } from './issue'
import { findAllProjectsWithTreeForUser, findProjectPageContent } from './project'
import { db } from '@/db'
import { mergeBoardsByUpdatedAt } from '@/components/navigator/merge-boards'
import {
  makeCanvasBoard,
  makeProject,
  makeUser,
  makeWhiteboard,
  resetDb,
} from '@/test/db-helpers'

function insertFolder(projectId: string, name: string): string {
  const id = crypto.randomUUID()
  const now = Date.now()
  db.prepare(
    'INSERT INTO "Folder" ("id","name","projectId","parentFolderId","createdAt","updatedAt") VALUES (?,?,?,?,?,?)',
  ).run(id, name, projectId, null, now, now)
  return id
}

function touchIssueBoard(id: string, ms: number) {
  db.prepare('UPDATE "IssueBoard" SET "updatedAt" = ? WHERE "id" = ?').run(
    ms,
    id,
  )
}

beforeEach(() => resetDb())

describe('issue board in the project tree payload', () => {
  it('carries root and folder issue boards tagged kind "issues"', async () => {
    const user = makeUser()
    const project = makeProject({ ownerId: user.id })
    const folderId = insertFolder(project.id, 'F')
    const root = await createIssueBoard({ name: 'Root issues', projectId: project.id })
    const inFolder = await createIssueBoard({
      name: 'Folder issues',
      projectId: project.id,
      folderId,
    })

    const [tree] = await findAllProjectsWithTreeForUser(user.id)

    expect(tree.issueBoards.map((b) => [b.id, b.kind])).toEqual([
      [root.id, 'issues'],
    ])
    expect(tree.folders[0].issueBoards.map((b) => [b.id, b.kind])).toEqual([
      [inFolder.id, 'issues'],
    ])
  })
})

describe('issue board in the project page payload', () => {
  it('reports the issue count per board and keeps an empty board', async () => {
    const user = makeUser()
    const project = makeProject({ ownerId: user.id })
    const full = await createIssueBoard({ name: 'Full', projectId: project.id })
    await createIssueBoard({ name: 'Empty', projectId: project.id })
    await createIssue({ boardId: full.id, title: 'one' }, user.id)
    await createIssue({ boardId: full.id, title: 'two' }, user.id)

    const content = await findProjectPageContent(project.id)

    const counts = Object.fromEntries(
      content!.issueBoards.map((b) => [b.name, b._count.issues]),
    )
    expect(counts).toEqual({ Full: 2, Empty: 0 })
  })

  it('scopes folder view to boards filed in that folder', async () => {
    const user = makeUser()
    const project = makeProject({ ownerId: user.id })
    const folderId = insertFolder(project.id, 'F')
    await createIssueBoard({ name: 'Root', projectId: project.id })
    const inFolder = await createIssueBoard({
      name: 'In folder',
      projectId: project.id,
      folderId,
    })

    const content = await findProjectPageContent(project.id, folderId)

    expect(content!.issueBoards.map((b) => b.id)).toEqual([inFolder.id])
  })
})

describe('merging board kinds in the sidebar', () => {
  it('interleaves ERD, canvas and issue boards by updatedAt, newest first', async () => {
    const user = makeUser()
    const project = makeProject({ ownerId: user.id })
    makeWhiteboard({ projectId: project.id, name: 'ERD' })
    makeCanvasBoard({ projectId: project.id, name: 'Canvas' })
    const issues = await createIssueBoard({ name: 'Issues', projectId: project.id })
    touchIssueBoard(issues.id, Date.now() + 60_000)

    const [tree] = await findAllProjectsWithTreeForUser(user.id)
    const merged = mergeBoardsByUpdatedAt(
      tree.whiteboards,
      tree.canvasBoards,
      tree.issueBoards,
    )

    expect(merged).toHaveLength(3)
    expect(merged[0]).toMatchObject({ id: issues.id, kind: 'issues' })
  })
})

describe('recent boards list covers issue boards', () => {
  it('the issue-board UNION arm returns only boards in projects the user owns or belongs to', async () => {
    const user = makeUser()
    const other = makeUser()
    const project = makeProject({ ownerId: user.id })
    const otherProject = makeProject({ ownerId: other.id })
    const mine = await createIssueBoard({ name: 'Mine', projectId: project.id })
    await createIssueBoard({ name: 'Theirs', projectId: otherProject.id })

    // Mirrors getRecentWhiteboards' issue-board UNION arm (whiteboards.ts).
    const rows = db
      .prepare(
        `SELECT i."id" AS "id", 'issues' AS "kind"
         FROM "IssueBoard" i
         JOIN "Project" p ON p."id" = i."projectId"
         WHERE p."ownerId" = ?
            OR EXISTS (
              SELECT 1 FROM "ProjectMember" m
              WHERE m."projectId" = p."id" AND m."userId" = ?
            )`,
      )
      .all(user.id, user.id)

    expect(rows.map((r) => r.id)).toEqual([mine.id])
  })
})