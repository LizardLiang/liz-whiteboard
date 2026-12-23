// @vitest-environment jsdom
// src/components/navigator/create-dialog-reopen.test.tsx
// A create that answers after its dialog was cancelled and opened again leaves
// the new opening, and what was typed in it, alone.

import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { toast } from 'sonner'
import { CreateFolderDialog } from './CreateFolderDialog'
import { CreateWhiteboardDialog } from './CreateWhiteboardDialog'
import { CreateCanvasBoardDialog } from './CreateCanvasBoardDialog'
import { CreateIssueBoardDialog } from './CreateIssueBoardDialog'
import type { ComponentType } from 'react'
import { createFolderFn } from '@/routes/api/folders'
import { createWhiteboardFn } from '@/routes/api/whiteboards'
import { createCanvasBoardFn } from '@/lib/canvas-board/server-functions'
import { createIssueBoardFn } from '@/lib/issue-board/server-functions'

vi.mock('@/routes/api/folders', () => ({ createFolderFn: vi.fn() }))
vi.mock('@/routes/api/whiteboards', () => ({ createWhiteboardFn: vi.fn() }))
vi.mock('@/lib/canvas-board/server-functions', () => ({
  createCanvasBoardFn: vi.fn(),
}))
vi.mock('@/lib/issue-board/server-functions', () => ({
  createIssueBoardFn: vi.fn(),
  listIssueBoardKeysFn: vi.fn(() => Promise.resolve([])),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
const navigate = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

type DialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string
}

function Harness({ Dialog }: { Dialog: ComponentType<DialogProps> }) {
  const [open, setOpen] = useState(true)
  return (
    <>
      <button onClick={() => setOpen(true)}>reopen</button>
      <Dialog open={open} onOpenChange={setOpen} projectId="proj-1" />
    </>
  )
}

describe('a late create and a reopened dialog', () => {
  it.each([
    ['folder', CreateFolderDialog, createFolderFn],
    ['whiteboard', CreateWhiteboardDialog, createWhiteboardFn],
    ['canvas board', CreateCanvasBoardDialog, createCanvasBoardFn],
    ['issue board', CreateIssueBoardDialog, createIssueBoardFn],
  ] as const)('%s', async (_kind, Dialog, fn) => {
    let answer!: (value: unknown) => void
    vi.mocked(fn as typeof createFolderFn).mockImplementation(
      () => new Promise((resolve) => (answer = resolve)) as never,
    )
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Harness Dialog={Dialog} />
      </QueryClientProvider>,
    )
    const nameInput = () =>
      screen.getByRole('dialog').querySelector('input') as HTMLInputElement
    fireEvent.change(nameInput(), { target: { value: 'One' } })
    fireEvent.submit(screen.getByRole('dialog').querySelector('form')!)
    await vi.waitFor(() => expect(fn).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'reopen' }))
    fireEvent.change(nameInput(), { target: { value: 'Two' } })

    await act(async () => answer({ id: 'new-1', name: 'One' }))
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled())

    expect(nameInput().value).toBe('Two')
    // Leaving the page would take the reopened dialog with it.
    expect(navigate).not.toHaveBeenCalled()
  })
})
