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
import {
  createProjectFn,
  deleteProjectFn,
  getProjectsWithTree,
} from '@/routes/api/projects'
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
  whiteboards: [
    board('wb-1', 'A Whiteboard', 'whiteboard'),
    board('wb-2', 'Second Whiteboard', 'whiteboard'),
  ],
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

let actedOn: Element | null = null

async function openTree() {
  actedOn = null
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
  const previous =
    row === actedOn ? null : screen.queryByTestId('row-actions-column')
  actedOn = row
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

describe('a request that finishes after the same dialog was reopened', () => {
  it('a late rename keeps the reopened Rename dialog and its text', async () => {
    const answer = held(updateWhiteboardFn)
    await openTree()
    const first = await rowAction('A Whiteboard', 'Rename')
    fireEvent.submit(first.querySelector('form')!)
    fireEvent.click(within(first).getByRole('button', { name: 'Cancel' }))
    const second = await rowAction('A Whiteboard', 'Rename')
    fireEvent.change(second.querySelector('input')!, {
      target: { value: 'Typed again' },
    })

    await answer({ id: 'wb-1', name: 'A Whiteboard' })
    await succeeded()

    expect(screen.getByRole('dialog').querySelector('input')!.value).toBe(
      'Typed again',
    )
  })

  it('a late create keeps the reopened Create project dialog', async () => {
    const answer = held(createProjectFn)
    await openTree()
    const openCreate = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create project' }))
      return screen.findByRole('dialog')
    }
    const first = await openCreate()
    fireEvent.change(first.querySelector('input')!, {
      target: { value: 'One' },
    })
    fireEvent.submit(first.querySelector('form')!)
    fireEvent.click(within(first).getByRole('button', { name: 'Cancel' }))
    const second = await openCreate()
    fireEvent.change(second.querySelector('input')!, {
      target: { value: 'Two' },
    })

    await answer({ id: 'proj-2', name: 'One' })
    await succeeded()

    expect(screen.getByRole('dialog').querySelector('input')!.value).toBe('Two')
  })
})

describe('a delete that is running', () => {
  it('closes a Delete dialog reopened for the item once it is deleted', async () => {
    const answer = held(deleteWhiteboardFn)
    await openTree()
    const first = await rowAction('A Whiteboard', 'Delete')
    fireEvent.click(within(first).getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(first).getByRole('button', { name: 'Cancel' }))
    await rowAction('A Whiteboard', 'Delete')

    await answer({ success: true })
    await succeeded()

    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('a finished delete leaves a dialog about another item open', async () => {
    const answer = held(deleteWhiteboardFn)
    await openTree()
    const first = await rowAction('A Whiteboard', 'Delete')
    fireEvent.click(within(first).getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(first).getByRole('button', { name: 'Cancel' }))
    await rowAction('A Folder', 'Delete')

    await answer({ success: true })
    await succeeded()

    expect(screen.getByRole('dialog').textContent).toContain('A Folder')
  })

  it('leaves Delete for another item of the same kind usable', async () => {
    held(deleteWhiteboardFn)
    await openTree()
    const first = await rowAction('A Whiteboard', 'Delete')
    fireEvent.click(within(first).getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(first).getByRole('button', { name: 'Cancel' }))

    const other = await rowAction('Second Whiteboard', 'Delete')
    expect(
      within(other).getByRole('button', { name: 'Delete' }),
    ).toHaveProperty('disabled', false)
    fireEvent.click(within(other).getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(other).getByRole('button', { name: 'Cancel' }))

    // The first delete is still running, so its own dialog stays locked.
    const again = await rowAction('A Whiteboard', 'Delete')
    expect(
      within(again).getByRole('button', { name: 'Delete' }),
    ).toHaveProperty('disabled', true)
  })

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

describe('creating a project', () => {
  it('a second press while the first is running sends no second request', async () => {
    const answer = held(createProjectFn)
    await openTree()
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(dialog.querySelector('input')!, {
      target: { value: 'One' },
    })
    const create = within(dialog).getByRole('button', { name: 'Create' })

    fireEvent.click(create)
    await vi.waitFor(() => expect(create).toHaveProperty('disabled', true))
    fireEvent.click(create)
    await answer({ id: 'proj-2', name: 'One' })
    await succeeded()

    expect(createProjectFn).toHaveBeenCalledTimes(1)
  })
})
