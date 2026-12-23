// src/components/navigator/CreateIssueBoardDialog.tsx
// Dialog for creating a new issue board; mirrors CreateCanvasBoardDialog.tsx.
// The Key field (the SIP in SIP-01) follows the name until the user types in it.

import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { useDialogOpening } from './use-dialog-opening'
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
import { useT } from '@/lib/i18n/use-t'
import { tError } from '@/lib/i18n/t-error'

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
  const t = useT()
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

  const opening = useDialogOpening(open)

  const createIssueBoardMutation = useMutation({
    mutationFn: (data: CreateIssueBoard) => createIssueBoardFn({ data }),
    onMutate: () => opening.current,
    onSuccess: (board, _variables, sentFrom) => {
      if (isUnauthorizedError(board)) {
        toast.error(t('toast.sessionExpired'), {
          description: t('toast.loginAgain'),
        })
        return
      }
      queryClient.invalidateQueries({ queryKey: ['projects'] })
      queryClient.invalidateQueries({ queryKey: ['projects', 'tree'] })
      queryClient.invalidateQueries({ queryKey: ['project-page'] })
      queryClient.invalidateQueries({ queryKey: ['issue-board-keys'] })
      toast.success(t('issues.navigator.created'), {
        description: t('toast.createdDesc', { name: board.name }),
      })
      // Closing and moving on would both take away a dialog opened again while
      // this request ran.
      if (opening.current === sentFrom) {
        onOpenChange(false)
        setName('')
        setTypedKey(null)
        navigate({
          to: '/issues/$boardId',
          params: { boardId: board.id },
        })
      }
    },
    onError: (error: Error) => {
      toast.error(t('issues.navigator.failCreate'), {
        description: tError(t, error) || t('toast.unexpected'),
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
            <DialogTitle>{t('issues.navigator.createTitle')}</DialogTitle>
            <DialogDescription>
              {t('issues.navigator.createDesc')}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="issue-board-name">{t('common.name')}</Label>
              <Input
                id="issue-board-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('issues.navigator.placeholder')}
                required
                autoFocus
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="issue-board-key">
                {t('issues.navigator.key')}
              </Label>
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
                  ? t('issues.navigator.keyRule')
                  : keyOwner !== undefined
                    ? t('issues.navigator.keyTaken', {
                        key,
                        name: keyOwner.name,
                      })
                    : t('issues.navigator.keyPreview', { key })}
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
            >
              {t('common.cancel')}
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
              {createIssueBoardMutation.isPending
                ? t('common.creating')
                : t('common.create')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
