// src/components/navigator/CreateIssueBoardDialog.tsx
// Dialog for creating a new issue board; mirrors CreateCanvasBoardDialog.tsx.

import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import type { CreateIssueBoard } from '@/data/schema'
import { isUnauthorizedError } from '@/lib/auth/errors'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { createIssueBoardFn } from '@/lib/issue-board/server-functions'

interface CreateIssueBoardDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectId: string
  folderId?: string
}

export function CreateIssueBoardDialog({
  open,
  onOpenChange,
  projectId,
  folderId,
}: CreateIssueBoardDialogProps) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [name, setName] = useState('')

  const createIssueBoardMutation = useMutation({
    mutationFn: (data: CreateIssueBoard) => createIssueBoardFn({ data }),
    onSuccess: (board) => {
      if (isUnauthorizedError(board)) {
        toast.error('Session expired', { description: 'Please log in again.' })
        return
      }
      queryClient.invalidateQueries({ queryKey: ['projects'] })
      queryClient.invalidateQueries({ queryKey: ['projects', 'tree'] })
      queryClient.invalidateQueries({ queryKey: ['project-page'] })
      onOpenChange(false)
      setName('')
      toast.success('Issue board created!', {
        description: `${board.name} has been created successfully.`,
      })
      navigate({
        to: '/issues/$boardId',
        params: { boardId: board.id },
      })
    },
    onError: (error: Error) => {
      toast.error('Failed to create issue board', {
        description: error.message || 'An unexpected error occurred.',
      })
    },
  })

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      await createIssueBoardMutation.mutateAsync({
        name,
        projectId,
        folderId: folderId || undefined,
      })
    } catch {
      // Error handled by onError
    }
  }

  const handleOpenChange = (open: boolean) => {
    if (!open) {
      setName('')
    }
    onOpenChange(open)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>Create Issue Board</DialogTitle>
            <DialogDescription>
              Create a new issue board to track issues, with states, labels and sub-issues.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="issue-board-name">Name</Label>
              <Input
                id="issue-board-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="My Issue Board"
                required
                autoFocus
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={!name.trim() || createIssueBoardMutation.isPending}
            >
              {createIssueBoardMutation.isPending ? 'Creating...' : 'Create'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
