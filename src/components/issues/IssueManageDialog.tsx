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
import { useT } from '@/lib/i18n/use-t'

function ColorSwatches({
  value,
  onPick,
  label,
}: {
  value: string
  onPick: (color: (typeof ISSUE_COLORS)[number]) => void
  label: string
}) {
  const t = useT()
  return (
    <div
      className="flex gap-1"
      role="group"
      aria-label={t('issues.manage.colourGroup', { name: label })}
    >
      {ISSUE_COLORS.map((color) => (
        <button
          key={color}
          type="button"
          className={cn(
            'h-4 w-4 rounded-full border-2',
            color === value ? 'border-foreground' : 'border-transparent',
          )}
          style={{ background: color }}
          aria-label={t('issues.manage.colour', { color })}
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
  const t = useT()
  const [target, setTarget] = useState<string | undefined>(undefined)
  const blocked = needsTarget && affected > 0 && target === undefined
  return (
    <div
      className="mt-2 space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm"
      role="alertdialog"
      aria-label={t(
        noun === 'state'
          ? 'issues.manage.deleteState'
          : 'issues.manage.deleteLabel',
        { name },
      )}
    >
      <p>
        {t(
          noun === 'state'
            ? 'issues.manage.confirmStatePrefix'
            : 'issues.manage.confirmLabelPrefix',
        )}
        <strong>{name}</strong>
        {t('issues.manage.confirmSuffix')}{' '}
        {affected > 0
          ? t(`issues.manage.${noun}Used${affected === 1 ? 'One' : 'Other'}`, {
              count: affected,
            })
          : t('issues.manage.noneUse')}
      </p>
      {affected > 0 && (
        <Select value={target ?? ''} onValueChange={setTarget}>
          <SelectTrigger
            className="w-full"
            aria-label={t(
              noun === 'state'
                ? 'issues.manage.moveIssuesTo'
                : 'issues.manage.moveIssuesToLabel',
            )}
          >
            <SelectValue
              placeholder={t(
                noun === 'state'
                  ? 'issues.manage.movePlaceholder'
                  : needsTarget
                    ? 'issues.manage.givePlaceholder'
                    : 'issues.manage.giveOptional',
              )}
            />
          </SelectTrigger>
          <SelectContent>
            {targets.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="outline" size="sm" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button
          variant="destructive"
          size="sm"
          disabled={blocked}
          onClick={() => onConfirm(target)}
        >
          {t(
            noun === 'state'
              ? 'issues.manage.confirmDeleteState'
              : 'issues.manage.confirmDeleteLabel',
          )}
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
  const t = useT()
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
          aria-label={t('issues.manage.stateName', { name: state.label })}
          className="h-8 flex-1"
        />
        <Button
          variant={state.isDefault ? 'secondary' : 'ghost'}
          size="sm"
          disabled={state.isDefault}
          aria-pressed={state.isDefault}
          title={t('issues.manage.defaultTitle')}
          onClick={() =>
            void actions.updateState(state.id, { isDefault: true })
          }
        >
          {t('issues.manage.default')}
        </Button>
        <Button
          variant={state.isCompleted ? 'secondary' : 'ghost'}
          size="sm"
          disabled={state.isCompleted}
          aria-pressed={state.isCompleted}
          title={t('issues.manage.completedTitle')}
          onClick={() =>
            void actions.updateState(state.id, { isCompleted: true })
          }
        >
          {t('issues.manage.completed')}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          disabled={index === 0}
          aria-label={t('issues.manage.moveUp', { name: state.label })}
          onClick={() => void actions.moveState(state.id, 'up')}
        >
          <ArrowUp className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          disabled={index === total - 1}
          aria-label={t('issues.manage.moveDown', { name: state.label })}
          onClick={() => void actions.moveState(state.id, 'down')}
        >
          <ArrowDown className="h-4 w-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          disabled={locked}
          title={locked ? t('issues.manage.lockedTitle') : undefined}
          aria-label={t('issues.manage.deleteState', { name: state.label })}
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
  const t = useT()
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
          aria-label={t('issues.manage.labelName', { name: label.name })}
          className="h-8 flex-1"
        />
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          aria-label={t('issues.manage.deleteLabel', { name: label.name })}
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
  const t = useT()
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
        {t('issues.manage.add')}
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
  const t = useT()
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
        {t('issues.manage.key')}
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
          {t('issues.manage.saveKey')}
        </Button>
      </div>
      <p
        id="issue-board-key-hint"
        className={cn(
          'text-xs',
          valid ? 'text-muted-foreground' : 'text-destructive',
        )}
      >
        {t('issues.manage.keyHint', { key })}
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
  const t = useT()
  const orderedStates = [...states].sort((a, b) => a.position - b.position)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t('issues.manage.title')}</DialogTitle>
          <DialogDescription>
            {t('issues.manage.description')}
          </DialogDescription>
        </DialogHeader>
        <Tabs defaultValue="states">
          <TabsList>
            <TabsTrigger value="states">
              {t('issues.manage.statesTab')}
            </TabsTrigger>
            <TabsTrigger value="labels">
              {t('issues.manage.labelsTab')}
            </TabsTrigger>
            <TabsTrigger value="board">
              {t('issues.manage.boardTab')}
            </TabsTrigger>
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
              placeholder={t('issues.manage.newStateName')}
              maxLength={32}
              onAdd={(name) => actions.createState(name)}
            />
          </TabsContent>
          <TabsContent value="labels" className="space-y-3">
            {labels.length === 0 && (
              <p className="text-sm text-muted-foreground">
                {t('issues.manage.noLabels')}
              </p>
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
              placeholder={t('issues.manage.newLabelName')}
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
