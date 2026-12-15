// src/components/issues/IssueManageDialog.tsx
// The "Manage" dialog: edit a board's workflow states and labels. Rename,
// recolour, reorder (states), set the default / completed state, and delete
// with the affected count and a reassign target.

import { useState } from 'react'
import { ArrowDown, ArrowUp, Trash2 } from 'lucide-react'
import type { IssueLabelRecord, IssueStateRecord } from '@/data/models'
import type { IssueBoardActions } from '@/hooks/use-issue-board-actions'
import { ISSUE_COLORS } from '@/data/schema'
import { isValidIssueKey, normalizeIssueKey } from '@/lib/issue-board/issue-key'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'

function ColorSwatches({
  value,
  onPick,
  label,
}: {
  value: string
  onPick: (color: (typeof ISSUE_COLORS)[number]) => void
  label: string
}) {
  return (
    <div className="flex gap-1" role="group" aria-label={`${label} colour`}>
      {ISSUE_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          className={cn(
            'h-4 w-4 rounded-full border-2',
            color === value ? 'border-foreground' : 'border-transparent',
          )}
          style={{ background: color }}
          aria-label={`Colour ${color}`}
          aria-pressed={color === value}
          onClick={() => color !== value && onPick(color)}
        />
      ))}
    </div>
  )
}

/** The delete confirmation: affected count and where those issues go. */
function DeleteConfirm({
  noun,
  name,
  affected,
  targets,
  needsTarget,
  onConfirm,
  onCancel,
}: {
  noun: 'state' | 'label'
  name: string
  affected: number
  targets: Array<{ id: string; name: string }>
  /** A state holding issues must name where they go; a label need not. */
  needsTarget: boolean
  onConfirm: (reassignTo: string | undefined) => void
  onCancel: () => void
}) {
  const [target, setTarget] = useState<string | undefined>(undefined)
  const blocked = needsTarget && affected > 0 && target === undefined
  return (
    <div
      className="mt-2 space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm"
      role="alertdialog"
      aria-label={`Delete ${noun} ${name}`}
    >
      <p>
        Delete {noun} <strong>{name}</strong>?{' '}
        {affected > 0
          ? `${affected} issue${affected === 1 ? '' : 's'} ${noun === 'state' ? 'use it' : 'carry it'}.`
          : 'No issues use it.'}
      </p>
      {affected > 0 && (
        <Select value={target ?? ''} onValueChange={setTarget}>
          <SelectTrigger
            className="w-full"
            aria-label={
              noun === 'state' ? 'Move issues to' : 'Move issues to label'
            }
          >
            <SelectValue
              placeholder={
                noun === 'state'
                  ? 'Move those issues to...'
                  : needsTarget
                    ? 'Give those issues...'
                    : 'Give those issues another label (optional)'
              }
            />
          </SelectTrigger>
          <SelectContent>
            {targets.map((t) => (
              <SelectItem key={t.id} value={t.id}>
                {t.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="outline" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          size="sm"
          disabled={blocked}
          onClick={() => onConfirm(target)}
        >
          Delete {noun}
        </Button>
      </div>
    </div>
  )
}

function StateRow({
  state,
  index,
  total,
  allStates,
  actions,
}: {
  state: IssueStateRecord
  index: number
  total: number
  allStates: Array<IssueStateRecord>
  actions: IssueBoardActions
}) {
  const [name, setName] = useState(state.label)
  const [deleting, setDeleting] = useState<number | null>(null)
  const locked = state.isDefault || state.isCompleted

  const commitName = () => {
    const next = name.trim()
    if (next === state.label) return
    if (next.length === 0) {
      setName(state.label)
      return
    }
    void actions.updateState(state.id, { label: next }).then((r) => {
      if (!r) setName(state.label)
    })
  }

  return (
    <li className="rounded-md border p-2" data-testid="manage-state-row">
      <div className="flex items-center gap-2">
        <Input
          value={name}
          maxLength={32}
          onChange={(e) => setName(e.target.value)}
          onBlur={commitName}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          aria-label={`Name of state ${state.label}`}
          className="h-8 flex-1"
        />
        <Button
          variant={state.isDefault ? 'secondary' : 'ghost'}
          size="sm"
          disabled={state.isDefault}
          aria-pressed={state.isDefault}
          title="New issues start in the default state"
          onClick={() =>
            void actions.updateState(state.id, { isDefault: true })
          }
        >
          Default
        </Button>
        <Button
          variant={state.isCompleted ? 'secondary' : 'ghost'}
          size="sm"
          disabled={state.isCompleted}
          aria-pressed={state.isCompleted}
          title="Issues in the completed state count as done"
          onClick={() =>
            void actions.updateState(state.id, { isCompleted: true })
          }
        >
          Completed
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          disabled={index === 0}
          aria-label={`Move ${state.label} up`}
          onClick={() => void actions.moveState(state.id, 'up')}
        >
          <ArrowUp className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          disabled={index === total - 1}
          aria-label={`Move ${state.label} down`}
          onClick={() => void actions.moveState(state.id, 'down')}
        >
          <ArrowDown className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          disabled={locked}
          title={
            locked
              ? 'The default and completed states cannot be deleted'
              : undefined
          }
          aria-label={`Delete state ${state.label}`}
          onClick={async () => {
            const usage = await actions.stateUsage(state.id)
            if (usage) setDeleting(usage.issues)
          }}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>
      <div className="mt-2">
        <ColorSwatches
          value={state.color}
          label={state.label}
          onPick={(color) => void actions.updateState(state.id, { color })}
        />
      </div>
      {deleting !== null && (
        <DeleteConfirm
          noun="state"
          name={state.label}
          affected={deleting}
          needsTarget
          targets={allStates
            .filter((s) => s.id !== state.id)
            .map((s) => ({ id: s.id, name: s.label }))}
          onCancel={() => setDeleting(null)}
          onConfirm={(reassignTo) => {
            setDeleting(null)
            void actions.deleteState(state.id, reassignTo)
          }}
        />
      )}
    </li>
  )
}

function LabelRow({
  label,
  allLabels,
  actions,
}: {
  label: IssueLabelRecord
  allLabels: Array<IssueLabelRecord>
  actions: IssueBoardActions
}) {
  const [name, setName] = useState(label.name)
  const [deleting, setDeleting] = useState<number | null>(null)

  const commitName = () => {
    const next = name.trim()
    if (next === label.name) return
    if (next.length === 0) {
      setName(label.name)
      return
    }
    void actions.updateLabel(label.id, { name: next }).then((r) => {
      if (!r) setName(label.name)
    })
  }

  return (
    <li className="rounded-md border p-2" data-testid="manage-label-row">
      <div className="flex items-center gap-2">
        <Input
          value={name}
          maxLength={40}
          onChange={(e) => setName(e.target.value)}
          onBlur={commitName}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          aria-label={`Name of label ${label.name}`}
          className="h-8 flex-1"
        />
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          aria-label={`Delete label ${label.name}`}
          onClick={async () => {
            const usage = await actions.labelUsage(label.id)
            if (usage) setDeleting(usage.issues)
          }}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>
      <div className="mt-2">
        <ColorSwatches
          value={label.color}
          label={label.name}
          onPick={(color) => void actions.updateLabel(label.id, { color })}
        />
      </div>
      {deleting !== null && (
        <DeleteConfirm
          noun="label"
          name={label.name}
          affected={deleting}
          needsTarget={false}
          targets={allLabels
            .filter((l) => l.id !== label.id)
            .map((l) => ({ id: l.id, name: l.name }))}
          onCancel={() => setDeleting(null)}
          onConfirm={(reassignTo) => {
            setDeleting(null)
            void actions.deleteLabel(label.id, reassignTo)
          }}
        />
      )}
    </li>
  )
}

function AddRow({
  placeholder,
  maxLength,
  onAdd,
}: {
  placeholder: string
  maxLength: number
  onAdd: (name: string) => Promise<unknown>
}) {
  const [value, setValue] = useState('')
  const submit = async () => {
    const name = value.trim()
    if (name.length === 0) return
    const created = await onAdd(name)
    if (created) setValue('')
  }
  return (
    <form
      className="flex gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <Input
        value={value}
        maxLength={maxLength}
        onChange={(e) => setValue(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className="h-8"
      />
      <Button type="submit" size="sm" disabled={value.trim().length === 0}>
        Add
      </Button>
    </form>
  )
}

/** The board key: uppercase, 2-5 letters or digits, starting with a letter. */
function KeyField({
  boardKey,
  actions,
}: {
  boardKey: string
  actions: IssueBoardActions
}) {
  const [text, setText] = useState(boardKey)
  const key = normalizeIssueKey(text)
  const valid = isValidIssueKey(key)
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault()
        if (valid && key !== boardKey) void actions.updateBoardKey(key)
      }}
    >
      <label className="text-sm font-medium" htmlFor="issue-board-key">
        Key
      </label>
      <div className="flex gap-2">
        <Input
          id="issue-board-key"
          value={text}
          maxLength={5}
          className="w-32 uppercase"
          onChange={(e) => setText(e.target.value)}
          aria-invalid={!valid}
          aria-describedby="issue-board-key-hint"
        />
        <Button type="submit" disabled={!valid || key === boardKey}>
          Save key
        </Button>
      </div>
      <p
        id="issue-board-key-hint"
        className={cn(
          'text-xs',
          valid ? 'text-muted-foreground' : 'text-destructive',
        )}
      >
        2-5 letters or digits, starting with a letter. Issues show as {key}-01.
        Links to issues keep working when the key changes.
      </p>
    </form>
  )
}

export function IssueManageDialog({
  open,
  onOpenChange,
  boardKey,
  states,
  labels,
  actions,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  boardKey: string
  states: Array<IssueStateRecord>
  labels: Array<IssueLabelRecord>
  actions: IssueBoardActions
}) {
  const orderedStates = [...states].sort((a, b) => a.position - b.position)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Manage board</DialogTitle>
          <DialogDescription>
            States are the columns of this board; labels tag issues; the key
            prefixes every issue code. Changes apply to this board only.
          </DialogDescription>
        </DialogHeader>
        <Tabs defaultValue="states">
          <TabsList>
            <TabsTrigger value="states">States</TabsTrigger>
            <TabsTrigger value="labels">Labels</TabsTrigger>
            <TabsTrigger value="board">Board</TabsTrigger>
          </TabsList>
          <TabsContent value="states" className="space-y-3">
            <ul className="space-y-2">
              {orderedStates.map((s, i) => (
                <StateRow
                  key={`${s.id}:${s.label}`}
                  state={s}
                  index={i}
                  total={orderedStates.length}
                  allStates={orderedStates}
                  actions={actions}
                />
              ))}
            </ul>
            <AddRow
              placeholder="New state name"
              maxLength={32}
              onAdd={(name) => actions.createState(name)}
            />
          </TabsContent>
          <TabsContent value="labels" className="space-y-3">
            {labels.length === 0 && (
              <p className="text-sm text-muted-foreground">No labels yet.</p>
            )}
            <ul className="space-y-2">
              {labels.map((l) => (
                <LabelRow
                  key={`${l.id}:${l.name}`}
                  label={l}
                  allLabels={labels}
                  actions={actions}
                />
              ))}
            </ul>
            <AddRow
              placeholder="New label name"
              maxLength={40}
              onAdd={(name) => actions.createLabel(name)}
            />
          </TabsContent>
          <TabsContent value="board" className="space-y-3">
            <KeyField boardKey={boardKey} actions={actions} />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
