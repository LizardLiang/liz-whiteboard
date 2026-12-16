// src/components/navigator/CreateIssueBoardDialog.tsx
// Dialog for creating a new issue board; mirrors CreateCanvasBoardDialog.tsx.
// The Key field (the SIP in SIP-01) follows the name until the user types in it.

import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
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
import {
  createIssueBoardFn,
  listIssueBoardKeysFn,
} from '@/lib/issue-board/server-functions'
import {
  isValidIssueKey,
  normalizeIssueKey,
  prefillIssueKey,
} from '@/lib/issue-board/issue-key'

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
  const [typedKey, setTypedKey] = useState<string | null>(null)

  const keysQuery = useQuery({
    queryKey: ['issue-board-keys', projectId],
    queryFn: () => listIssueBoardKeysFn({ data: projectId }),
    enabled: open,
  })
  const usedKeys = Array.isArray(keysQuery.data) ? keysQuery.data : []
  const key =
    typedKey === null
      ? prefillIssueKey(
          name,
          usedKeys.map((b) => b.key),
        )
      : normalizeIssueKey(typedKey)
  const keyValid = isValidIssueKey(key)
  const keyOwner = usedKeys.find((b) => b.key === key)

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
      queryClient.invalidateQueries({ queryKey: ['issue-board-keys'] })
      onOpenChange(false)
      setName('')
      setTypedKey(null)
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
        key,
        projectId,
        folderId: folderId || undefined,
      })
    } catch {
      // Error handled by onError
    }
  }

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setName('')
      setTypedKey(null)
    }
    onOpenChange(next)
  }

  const keyOk = keyValid && keyOwner === undefined

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <form onSubmit={handleSubmit}>
          <DialogHeader>
            <DialogTitle>Create Issue Board</DialogTitle>
            <DialogDescription>
              Create a new issue board to track issues, with states, labels and
              sub-issues.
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
            <div className="space-y-2">
              <Label htmlFor="issue-board-key">Key</Label>
              <Input
                id="issue-board-key"
                value={key}
                onChange={(e) => setTypedKey(e.target.value)}
                maxLength={5}
                className="w-32 uppercase"
                aria-invalid={!keyOk}
                aria-describedby="issue-board-key-hint"
              />
              <p
                id="issue-board-key-hint"
                className={
                  keyOk
                    ? 'text-xs text-muted-foreground'
                    : 'text-xs text-destructive'
                }
              >
                {!keyValid
                  ? 'Use 2-5 letters or digits, starting with a letter.'
                  : keyOwner !== undefined
                    ? `Key ${key} is already used by board ${keyOwner.name}.`
                    : `Issues show as ${key}-01, ${key}-02, ...`}
              </p>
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
              disabled={
                !name.trim() ||
                !keyOk ||
                keysQuery.isPending ||
                createIssueBoardMutation.isPending
              }
            >
              {createIssueBoardMutation.isPending ? 'Creating...' : 'Create'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
