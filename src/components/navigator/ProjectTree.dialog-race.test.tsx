// @vitest-environment jsdom
// src/components/navigator/ProjectTree.dialog-race.test.tsx
// A request that finishes late closes its own dialog and no other, and a
// delete cannot be sent twice.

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
import {
  deleteWhiteboardFn,
  updateWhiteboardFn,
} from '@/routes/api/whiteboards'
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

/** A server call that answers when the test says so. */
function held(fn: unknown) {
  let answer!: (value: unknown) => void
  vi.mocked(fn as typeof deleteProjectFn).mockImplementation(
    () => new Promise((resolve) => (answer = resolve)) as never,
  )
  return async (value: unknown) => {
    await vi.waitFor(() => expect(fn).toHaveBeenCalled())
    await act(async () => answer(value))
  }
}

async function openTree() {
  vi.mocked(getProjectsWithTree).mockResolvedValue([project] as never)
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProjectTree />
    </QueryClientProvider>,
  )
  await screen.findByText('A Project')
  act(() => {
    fireEvent.click(screen.getByRole('button', { name: /toggle .* tree/i }))
  })
}

/** Press a row's action button. */
async function rowAction(rowName: string, action: string) {
  const row = (await screen.findByText(rowName)).closest('.group')!
  // Another row's column may still be open; wait for this row's own.
  const previous = screen.queryByTestId('row-actions-column')
  act(() => {
    fireEvent.pointerEnter(row)
  })
  const column = await vi.waitFor(() => {
    const open = screen.getByTestId('row-actions-column')
    expect(open).not.toBe(previous)
    return open
  })
  fireEvent.click(within(column).getByRole('button', { name: action }))
  return screen.findByRole('dialog')
}

const succeeded = () =>
  vi.waitFor(() => expect(toast.success).toHaveBeenCalled())

describe('a request that finishes after its dialog was left', () => {
  it('a late rename leaves the Delete dialog open', async () => {
    const answer = held(updateWhiteboardFn)
    await openTree()
    const rename = await rowAction('A Whiteboard', 'Rename')
    fireEvent.submit(rename.querySelector('form')!)
    fireEvent.click(within(rename).getByRole('button', { name: 'Cancel' }))
    await rowAction('A Folder', 'Delete')

    await answer({ id: 'wb-1', name: 'A Whiteboard' })
    await succeeded()

    expect(screen.getByRole('dialog').textContent).toContain('A Folder')
  })

  it('a move leaves the open dialog alone', async () => {
    const answer = held(updateWhiteboardFn)
    await openTree()
    await screen.findByText('A Folder')
    fireEvent.drop(screen.getByText('A Folder'), {
      dataTransfer: {
        getData: (key: string) => (key === 'whiteboardId' ? 'wb-1' : ''),
      },
    })
    await rowAction('A Whiteboard', 'Rename')

    await answer({ id: 'wb-1', name: 'A Whiteboard' })
    await succeeded()

    expect(screen.getByRole('dialog').querySelector('input')!.value).toBe(
      'A Whiteboard',
    )
  })

  it('a rename closes its own dialog', async () => {
    const answer = held(updateWhiteboardFn)
    await openTree()
    const rename = await rowAction('A Whiteboard', 'Rename')
    fireEvent.submit(rename.querySelector('form')!)

    await answer({ id: 'wb-1', name: 'A Whiteboard' })

    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})

describe('a delete that is running', () => {
  it.each([
    ['A Project', deleteProjectFn],
    ['A Folder', deleteFolderFn],
    ['A Whiteboard', deleteWhiteboardFn],
    ['A Canvas', deleteCanvasBoardFn],
    ['An Issue Board', deleteIssueBoardFn],
  ] as const)('%s: the Delete button is disabled', async (name, fn) => {
    const answer = held(fn)
    await openTree()
    const dialog = await rowAction(name, 'Delete')
    const button = within(dialog).getByRole('button', { name: 'Delete' })
    fireEvent.click(button)

    await vi.waitFor(() => expect(button).toHaveProperty('disabled', true))
    fireEvent.click(button)
    await answer({ success: true })
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
