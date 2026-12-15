// src/components/issues/IssueCreateDialog.tsx
// New-issue dialog. This is the list view's minimal form (title, state,
// priority, optional parent); the notes editor, labels, milestone and dates
// join it with the detail page. Ctrl+Enter submits.

import { useState } from 'react'
import type { IssueStateRecord } from '@/data/models'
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { ISSUE_PRIORITY_LABELS } from '@/lib/issue-board/list-model'

export interface CreateIssueValues {
  title: string
  stateId: string
  priority: number
  parentId?: string
}

export function IssueCreateDialog({
  states,
  defaultStateId,
  parent,
  onCreate,
  onClose,
}: {
  states: Array<IssueStateRecord>
  defaultStateId?: string
  parent?: { id: string; number: number; title: string }
  onCreate: (values: CreateIssueValues) => Promise<unknown>
  onClose: () => void
}) {
  const initialState =
    defaultStateId ??
    states.find((s) => s.isDefault)?.id ??
    (states.length > 0 ? states[0].id : '')
  const [title, setTitle] = useState('')
  const [stateId, setStateId] = useState(initialState)
  const [priority, setPriority] = useState(0)
  const [busy, setBusy] = useState(false)

  const canSubmit = title.trim().length > 0 && stateId !== '' && !busy

  const submit = async () => {
    if (!canSubmit) return
    setBusy(true)
    const created = await onCreate({
      title: title.trim(),
      stateId,
      priority,
      parentId: parent?.id,
    })
    setBusy(false)
    if (created) onClose()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault()
            void submit()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{parent ? 'New sub-issue' : 'New issue'}</DialogTitle>
          <DialogDescription>
            {parent
              ? `Filed under #${parent.number} ${parent.title}. Press Ctrl+Enter to create.`
              : 'Press Ctrl+Enter to create.'}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="issue-title">Title</Label>
            <Input
              id="issue-title"
              autoFocus
              value={title}
              maxLength={500}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="What needs doing?"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>State</Label>
              <Select value={stateId} onValueChange={setStateId}>
                <SelectTrigger className="w-full" aria-label="State">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {states.map((s) => (
                    <SelectItem key={s.id} value={s.id}>
                      {s.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Priority</Label>
              <Select
                value={String(priority)}
                onValueChange={(v) => setPriority(Number(v))}
              >
                <SelectTrigger className="w-full" aria-label="Priority">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ISSUE_PRIORITY_LABELS.map((label, value) => (
                    <SelectItem key={label} value={String(value)}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!canSubmit} onClick={() => void submit()}>
            Create issue
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
