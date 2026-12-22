// @vitest-environment jsdom
// src/components/navigator/ProjectTree.delete-session.test.tsx
// A delete the server refuses (the session ended) is never reported as done.

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { toast } from 'sonner'
import { ProjectTree } from './ProjectTree'
import type * as ReactRouterModule from '@tanstack/react-router'
import { deleteProjectFn, getProjectsWithTree } from '@/routes/api/projects'
import { deleteFolderFn } from '@/routes/api/folders'
import { deleteWhiteboardFn } from '@/routes/api/whiteboards'
import { deleteCanvasBoardFn } from '@/lib/canvas-board/server-functions'
import { deleteIssueBoardFn } from '@/lib/issue-board/server-functions'

vi.mock('@/routes/api/projects', () => ({
  getProjectsWithTree: vi.fn(),
  createProjectFn: vi.fn(),
  deleteProjectFn: vi.fn(),
  updateProjectFn: vi.fn(),
  getProjectPageContent: vi.fn(),
}))
vi.mock('@/routes/api/folders', () => ({
  deleteFolderFn: vi.fn(),
  updateFolderFn: vi.fn(),
  createFolderFn: vi.fn(),
}))
vi.mock('@/routes/api/whiteboards', () => ({
  deleteWhiteboardFn: vi.fn(),
  updateWhiteboardFn: vi.fn(),
  createWhiteboardFn: vi.fn(),
  getRecentWhiteboards: vi.fn(),
}))
vi.mock('@/lib/canvas-board/server-functions', () => ({
  deleteCanvasBoardFn: vi.fn(),
  updateCanvasBoardFn: vi.fn(),
  createCanvasBoardFn: vi.fn(),
  getCanvasBoardPage: vi.fn(),
}))
vi.mock('@/lib/issue-board/server-functions', () => ({
  deleteIssueBoardFn: vi.fn(),
  updateIssueBoardFn: vi.fn(),
  createIssueBoardFn: vi.fn(),
  getIssueBoardPage: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactRouterModule>()),
  useNavigate: () => vi.fn(),
  useParams: () => ({}),
  useRouterState: ({ select }: { select: (s: any) => any }) =>
    select({ location: { pathname: '/' } }),
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}))

const at = new Date('2026-01-01')
const board = (id: string, name: string, kind: string) => ({
  id,
  name,
  kind,
  updatedAt: at,
})
const project = {
  id: 'proj-1',
  name: 'A Project',
  description: null,
  createdAt: at,
  updatedAt: at,
  folders: [
    {
      id: 'folder-1',
      name: 'A Folder',
      parentFolderId: null,
      childFolders: [],
      whiteboards: [],
      canvasBoards: [],
      issueBoards: [],
    },
  ],
  whiteboards: [board('wb-1', 'A Whiteboard', 'whiteboard')],
  canvasBoards: [board('cv-1', 'A Canvas', 'canvas')],
  issueBoards: [board('is-1', 'An Issue Board', 'issues')],
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

/** Press Delete on the row called `name` while the server answers `answer`. */
async function confirmDelete(name: string, fn: unknown, answer: unknown) {
  const server = vi.mocked(fn as typeof deleteProjectFn)
  vi.mocked(getProjectsWithTree).mockResolvedValue([project] as never)
  server.mockResolvedValue(answer as never)
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProjectTree />
    </QueryClientProvider>,
  )
  await screen.findByText('A Project')
  act(() => {
    fireEvent.click(screen.getByRole('button', { name: /toggle .* tree/i }))
  })
  const row = (await screen.findByText(name)).closest('.group')!
  act(() => {
    fireEvent.pointerEnter(row)
  })
  const column = await screen.findByTestId('row-actions-column')
  fireEvent.click(within(column).getByRole('button', { name: 'Delete' }))
  const dialog = await screen.findByRole('dialog')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

  await vi.waitFor(() => expect(server).toHaveBeenCalled())
  await vi.waitFor(() =>
    expect(
      vi.mocked(toast.error).mock.calls.length +
        vi.mocked(toast.success).mock.calls.length,
    ).toBe(1),
  )
  expect(toast.success).not.toHaveBeenCalled()
}

describe('a delete answered UNAUTHORIZED', () => {
  it.each([
    ['A Project', deleteProjectFn],
    ['A Folder', deleteFolderFn],
    ['A Whiteboard', deleteWhiteboardFn],
    ['A Canvas', deleteCanvasBoardFn],
    ['An Issue Board', deleteIssueBoardFn],
  ] as const)(
    '%s: says the session expired, not "deleted"',
    async (name, fn) => {
      await confirmDelete(name, fn, { error: 'UNAUTHORIZED', status: 401 })
    },
  )
})

describe('a project or folder delete answered FORBIDDEN', () => {
  it.each([
    ['A Project', deleteProjectFn],
    ['A Folder', deleteFolderFn],
  ] as const)('%s: says it failed, not "deleted"', async (name, fn) => {
    await confirmDelete(name, fn, {
      error: 'FORBIDDEN',
      status: 403,
      message: 'Forbidden',
    })
  })
})
