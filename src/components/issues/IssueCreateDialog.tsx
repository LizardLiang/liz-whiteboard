// src/components/issues/IssueCreateDialog.tsx
// New-issue dialog: title, notes (live-preview editor), state, priority,
// labels, milestone, start and due dates, and an optional parent. Ctrl+Enter
// submits from any field, the editor included.

import { useEffect, useMemo, useRef, useState } from 'react'
import { MarkdownEditor } from './editor/MarkdownEditor'
import { LabelChip } from './issue-visuals'
import type { UploadFile } from './editor/uploads'
import type { IssueLabelRecord, IssueStateRecord } from '@/data/models'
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
import { cn } from '@/lib/utils'

export interface CreateIssueValues {
  title: string
  notes?: string
  stateId: string
  priority: number
  labelIds?: Array<string>
  milestone?: string | null
  startDate?: string | null
  dueDate?: string | null
  parentId?: string
}

export function IssueCreateDialog({
  states,
  labels = [],
  milestones = [],
  defaultStateId,
  parent,
  uploadFile,
  onCreate,
  onClose,
}: {
  states: Array<IssueStateRecord>
  labels?: Array<IssueLabelRecord>
  /** Milestones already used on the board, offered as suggestions. */
  milestones?: Array<string>
  defaultStateId?: string
  parent?: { id: string; code: string; title: string }
  /** Stores a pasted file; absent means the editor accepts no files. */
  uploadFile?: UploadFile
  onCreate: (values: CreateIssueValues) => Promise<unknown>
  onClose: () => void
}) {
  const initialState =
    defaultStateId ??
    states.find((s) => s.isDefault)?.id ??
    (states.length > 0 ? states[0].id : '')
  const [title, setTitle] = useState('')
  const [notes, setNotes] = useState('')
  const [stateId, setStateId] = useState(initialState)
  const [priority, setPriority] = useState(0)
  const [labelIds, setLabelIds] = useState<Array<string>>([])
  const [milestone, setMilestone] = useState('')
  const [startDate, setStartDate] = useState('')
  const [dueDate, setDueDate] = useState('')
  const [busy, setBusy] = useState(false)
  // True while onCreate runs; Cancel does nothing then, so it is disabled.
  const [creating, setCreating] = useState(false)
  // The notes as last typed or settled by the editor. The state above is a render
  // behind: an upload settles from a promise callback, so a submit that follows
  // it at once would still see the placeholder.
  const notesRef = useRef('')
  const pendingUploads = useRef(new Set<Promise<unknown>>())
  const trackedUpload = useMemo<UploadFile | undefined>(() => {
    if (uploadFile === undefined) return undefined
    return (file) => {
      const upload = uploadFile(file)
      const done = () => pendingUploads.current.delete(upload)
      pendingUploads.current.add(upload)
      upload.then(done, done)
      return upload
    }
  }, [uploadFile])

  const datesInOrder =
    startDate === '' || dueDate === '' || dueDate >= startDate
  const canSubmit =
    title.trim().length > 0 && stateId !== '' && !busy && datesInOrder

  // Set once the dialog is closed (Escape, Cancel, the backdrop): a submit that is
  // still waiting for a pasted file then ends without creating the issue, whose
  // editor is gone and would hold the upload placeholder in place of the file.
  const closedRef = useRef(false)
  // The dialog also ends when its parent unmounts it (browser Back, a route change):
  // a submit still waiting for a file must not create the issue then either.
  useEffect(() => {
    closedRef.current = false
    return () => {
      closedRef.current = true
    }
  }, [])
  // True while onCreate runs: that issue will exist, so the dialog stays until it
  // answers.
  const creatingRef = useRef(false)
  const close = () => {
    if (creatingRef.current) return
    closedRef.current = true
    onClose()
  }

  // Every field is disabled while busy, so the values this render holds are the
  // ones the user last saw and the ones created.
  const submit = async () => {
    if (!canSubmit) return
    setBusy(true)
    try {
      // Wait for the pasted files, then one task more so the editor has put
      // their embeds into the notes in place of the placeholders. The editor is
      // disabled meanwhile, and a file added all the same is waited for too.
      while (pendingUploads.current.size > 0) {
        await Promise.allSettled([...pendingUploads.current])
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      if (closedRef.current) return
      const finalNotes = notesRef.current
      creatingRef.current = true
      setCreating(true)
      const created = await onCreate({
        title: title.trim(),
        notes: finalNotes.length > 0 ? finalNotes : undefined,
        stateId,
        priority,
        labelIds: labelIds.length > 0 ? labelIds : undefined,
        milestone: milestone.trim() === '' ? undefined : milestone.trim(),
        startDate: startDate === '' ? undefined : startDate,
        dueDate: dueDate === '' ? undefined : dueDate,
        parentId: parent?.id,
      })
      if (created) onClose()
    } finally {
      creatingRef.current = false
      setCreating(false)
      setBusy(false)
    }
  }

  const toggleLabel = (id: string) =>
    setLabelIds((prev) =>
      prev.includes(id) ? prev.filter((l) => l !== id) : [...prev, id],
    )

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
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
              ? `Filed under ${parent.code} ${parent.title}. Press Ctrl+Enter to create.`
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
              disabled={busy}
              placeholder="What needs doing?"
            />
          </div>
          <div className="space-y-1.5">
            <Label id="issue-notes-label">Notes</Label>
            <MarkdownEditor
              value={notes}
              onChange={(next) => {
                notesRef.current = next
                setNotes(next)
              }}
              ariaLabelledBy="issue-notes-label"
              placeholder="Add notes in markdown."
              minHeight={120}
              maxHeight={240}
              uploadFile={trackedUpload}
              disabled={busy}
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>State</Label>
              <Select
                value={stateId}
                onValueChange={setStateId}
                disabled={busy}
              >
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
                disabled={busy}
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
          {labels.length > 0 && (
            <div className="space-y-1.5">
              <Label>Labels</Label>
              <div className="flex flex-wrap gap-1.5">
                {labels.map((label) => {
                  const on = labelIds.includes(label.id)
                  return (
                    <button
                      key={label.id}
                      type="button"
                      aria-pressed={on}
                      disabled={busy}
                      onClick={() => toggleLabel(label.id)}
                      className={cn(
                        'rounded-full outline-offset-2 transition-opacity focus-visible:outline-2',
                        on ? 'opacity-100' : 'opacity-40 hover:opacity-70',
                      )}
                    >
                      <LabelChip label={label} />
                    </button>
                  )
                })}
              </div>
            </div>
          )}
          <div className="grid grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="issue-milestone">Milestone</Label>
              <Input
                id="issue-milestone"
                list="issue-milestone-options"
                value={milestone}
                maxLength={120}
                disabled={busy}
                onChange={(e) => setMilestone(e.target.value)}
              />
              <datalist id="issue-milestone-options">
                {milestones.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="issue-start">Start date</Label>
              <Input
                id="issue-start"
                type="date"
                value={startDate}
                disabled={busy}
                onChange={(e) => setStartDate(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="issue-due">Due date</Label>
              <Input
                id="issue-due"
                type="date"
                value={dueDate}
                aria-invalid={!datesInOrder}
                disabled={busy}
                onChange={(e) => setDueDate(e.target.value)}
              />
            </div>
          </div>
          {!datesInOrder && (
            <p className="text-sm text-destructive" role="alert">
              Due date cannot be before the start date.
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={creating} onClick={close}>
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
