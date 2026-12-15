// src/lib/issue-board/authz.test.ts
// The issue server functions authorise with: resolve the project of the id
// they touch, then requireServerFnRole. The createServerFn wrapper cannot be
// called outside a request (same constraint as the canvas-board tests), so
// this exercises that exact pair against the real database and the real role
// check: the resolver for every id kind, and VIEWER / EDITOR / outsider /
// unknown-id outcomes.

import { beforeEach, describe, expect, it } from 'vitest'
import { requireServerFnRole } from '@/lib/auth/require-role'
import { upsertProjectMember } from '@/data/permission'
import {
  getIssueBoardProjectId,
  getIssueLabelProjectId,
  getIssueProjectId,
  getIssueStateProjectId,
} from '@/data/resolve-project'
import { createIssueBoard } from '@/data/issue-board'
import { createIssue } from '@/data/issue'
import { listIssueStates } from '@/data/issue-state'
import { createIssueLabel } from '@/data/issue-label'
import { makeProject, makeUser, resetDb } from '@/test/db-helpers'

beforeEach(() => resetDb())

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
  const issue = await createIssue({ boardId: board.id, title: 't' }, owner.id)
  const state = (await listIssueStates(board.id))[0]
  const label = await createIssueLabel({ boardId: board.id, name: 'l' })
  return {
    owner,
    viewer,
    editor,
    outsider,
    project,
    board,
    issue,
    state,
    label,
  }
}

describe('issue id resolvers', () => {
  it('map every id kind to the board project, and unknown ids to null', async () => {
    const w = await world()
    expect(await getIssueBoardProjectId(w.board.id)).toBe(w.project.id)
    expect(await getIssueProjectId(w.issue.id)).toBe(w.project.id)
    expect(await getIssueStateProjectId(w.state.id)).toBe(w.project.id)
    expect(await getIssueLabelProjectId(w.label.id)).toBe(w.project.id)
    const nope = '00000000-0000-4000-8000-000000000000'
    expect(await getIssueBoardProjectId(nope)).toBeNull()
    expect(await getIssueProjectId(nope)).toBeNull()
    expect(await getIssueStateProjectId(nope)).toBeNull()
    expect(await getIssueLabelProjectId(nope)).toBeNull()
  })
})

describe('role gate used by the issue server functions', () => {
  it('VIEWER may read but is refused a write', async () => {
    const w = await world()
    const projectId = await getIssueProjectId(w.issue.id)
    await expect(
      requireServerFnRole(w.viewer.id, projectId, 'VIEWER'),
    ).resolves.toBeUndefined()
    await expect(
      requireServerFnRole(w.viewer.id, projectId, 'EDITOR'),
    ).rejects.toThrow()
  })

  it('EDITOR and owner may write', async () => {
    const w = await world()
    const projectId = await getIssueBoardProjectId(w.board.id)
    await expect(
      requireServerFnRole(w.editor.id, projectId, 'EDITOR'),
    ).resolves.toBeUndefined()
    await expect(
      requireServerFnRole(w.owner.id, projectId, 'EDITOR'),
    ).resolves.toBeUndefined()
  })

  it('a user outside the project is refused even a read', async () => {
    const w = await world()
    const projectId = await getIssueBoardProjectId(w.board.id)
    await expect(
      requireServerFnRole(w.outsider.id, projectId, 'VIEWER'),
    ).rejects.toThrow()
  })

  it('an unknown id is refused the same way as a forbidden one', async () => {
    const w = await world()
    const unknown = await getIssueProjectId(
      '00000000-0000-4000-8000-000000000000',
    )
    const forbidden = await getIssueBoardProjectId(w.board.id)
    const a = await requireServerFnRole(w.owner.id, unknown, 'VIEWER').catch(
      (e) => e,
    )
    const b = await requireServerFnRole(
      w.outsider.id,
      forbidden,
      'VIEWER',
    ).catch((e) => e)
    expect(a).toBeInstanceOf(Error)
    expect(a.constructor).toBe(b.constructor)
    expect(a.message).toBe(b.message)
  })
})
