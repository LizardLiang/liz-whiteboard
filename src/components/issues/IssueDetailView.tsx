// src/components/issues/IssueDetailView.tsx
// The issue detail page: breadcrumb, prev/next and an overflow menu on top; the
// title and live-preview notes autosave in the main column (600 ms after the
// last key, and on blur); a side rail holds state, priority, labels, milestone
// and dates; sub-issues sit under the notes. Server state arrives as props from
// the route; every write goes through useIssueBoardActions.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  ChevronLeft,
  ChevronRight,
  Link2,
  MoreHorizontal,
  X,
} from 'lucide-react'
import { MarkdownEditor } from './editor/MarkdownEditor'
import { IssueAttachmentStrip } from './IssueAttachmentStrip'
import { IssueCreateDialog } from './IssueCreateDialog'
import { IssueQuickMenu } from './IssueQuickMenu'
import { agentPromptFor, writeClipboard } from './copy'
import { IssueCodeProvider, useBoardCodeOf } from './issue-code-context'
import { LabelChip, StateDot } from './issue-visuals'
import { priorityText } from './issue-text'
import { buildQuickMenuConfig } from './quick-menu-config'
import type { MarkdownEditorHandle } from './editor/MarkdownEditor'
import type { QuickMenuKind } from './IssueQuickMenu'
import type { IssueBoardPageData } from '@/lib/issue-board/server-functions'
import type { IssueRecord } from '@/data/models'
import { useIssueBoardActions } from '@/hooks/use-issue-board-actions'
import { useAutosaveField } from '@/hooks/use-autosave-field'
import { useToday } from '@/hooks/use-today'
import { useIssueUpload } from '@/hooks/use-issue-upload'
import { useI18n } from '@/lib/i18n/use-t'
import { hasMinimumRole } from '@/lib/auth/permissions'
import {
  ISSUE_PRIORITY_LABELS,
  isOverdue,
  isRealIsoDate,
} from '@/lib/issue-board/list-model'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { PhoneNavigatorButton } from '@/components/layout/BoardChip'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'

interface Anchor {
  top: number
  bottom: number
  left: number
}

function RailField({
  label,
  htmlFor,
  children,
}: {
  label: string
  htmlFor?: string
  children: React.ReactNode
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={htmlFor} className="text-xs text-muted-foreground">
        {label}
      </Label>
      {children}
    </div>
  )
}

export function IssueDetailView({
  data,
  issue,
}: {
  data: IssueBoardPageData
  issue: IssueRecord
}) {
  const { t, locale } = useI18n()
  const { board, states, labels, issues } = data
  const boardId = board.id
  const canEdit = hasMinimumRole(data.viewerRole, 'EDITOR')
  const actions = useIssueBoardActions(boardId)
  const uploadToIssue = useIssueUpload(boardId, issue.id)
  const uploadStaged = useIssueUpload(boardId)
  const navigate = useNavigate()
  const codeOf = useBoardCodeOf(board)
  const today = useToday()
  const editorRef = useRef<MarkdownEditorHandle>(null)
  const labelsButtonRef = useRef<HTMLButtonElement>(null)

  const [quickMenu, setQuickMenu] = useState<{
    kind: QuickMenuKind
    anchor: Anchor
  } | null>(null)
  const [creatingSub, setCreatingSub] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [subTitle, setSubTitle] = useState('')

  const orderedStates = useMemo(
    () => [...states].sort((a, b) => a.position - b.position),
    [states],
  )
  const children = useMemo(
    () => issues.filter((i) => i.parentId === issue.id),
    [issues, issue.id],
  )
  const milestones = useMemo(
    () => [
      ...new Set(
        issues.flatMap((i) => (i.milestone === null ? [] : [i.milestone])),
      ),
    ],
    [issues],
  )
  const position = issues.findIndex((i) => i.id === issue.id)
  const previous = position > 0 ? issues[position - 1] : null
  const next =
    position >= 0 && position < issues.length - 1 ? issues[position + 1] : null

  const goTo = useCallback(
    (target: IssueRecord) =>
      void navigate({
        to: '/issues/$boardId/$issueId',
        params: { boardId, issueId: target.id },
      }),
    [navigate, boardId],
  )

  // ---- Autosaved fields ----
  const titleField = useAutosaveField({
    stored: issue.title,
    save: async (value) => {
      // An empty title is not a valid issue; wait for the user to type one.
      if (value.trim().length === 0) return false
      return (
        (await actions.updateIssueFrom(issue.id, () => ({
          title: value.trim(),
        }))) !== undefined
      )
    },
  })
  const notesField = useAutosaveField({
    stored: issue.notes,
    save: async (value) =>
      (await actions.updateIssueFrom(issue.id, () => ({ notes: value }))) !==
      undefined,
  })

  const openQuickMenu = useCallback((kind: QuickMenuKind, anchor?: Anchor) => {
    const rect = labelsButtonRef.current?.getBoundingClientRect()
    setQuickMenu({
      kind,
      anchor:
        anchor ??
        (rect
          ? { top: rect.top, bottom: rect.bottom, left: rect.left }
          : {
              top: 140,
              bottom: 168,
              left: Math.max(16, window.innerWidth / 2 - 128),
            }),
    })
  }, [])

  // ---- Keyboard map (read through a ref so the listener is attached once) ----
  const dialogOpen = quickMenu !== null || creatingSub || confirmDelete
  const keymap = useRef({ dialogOpen, canEdit, issue, issues, boardId, codeOf })
  useEffect(() => {
    keymap.current = { dialogOpen, canEdit, issue, issues, boardId, codeOf }
  })
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented) return
      const k = keymap.current
      const target = event.target as HTMLElement | null
      // While the navigator drawer is open, keys belong to it and to the menus
      // it opens, which render outside it.
      if (document.querySelector('[data-testid=navigator-drawer]')) return
      const tag = target?.tagName
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target?.isContentEditable
      ) {
        return
      }
      if (k.dialogOpen) return

      if (
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === 'o'
      ) {
        event.preventDefault()
        if (k.canEdit) setCreatingSub(true)
        return
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (
        target?.closest(
          'button, a, [role=tab], [role=combobox], [role=checkbox], [role=menuitem]',
        )
      ) {
        return
      }
      if (event.key === 'l' && k.canEdit) {
        event.preventDefault()
        openQuickMenu('link')
      } else if (event.key === 'L' && k.canEdit) {
        event.preventDefault()
        openQuickMenu('parent')
      } else if (event.key === 'C' && !event.repeat) {
        event.preventDefault()
        void writeClipboard(
          t,
          agentPromptFor(k.issue, k.issues, k.boardId, k.codeOf),
          t('issues.clipboard.agentPrompt'),
        )
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [openQuickMenu, t])

  const quickMenuConfig = quickMenu
    ? buildQuickMenuConfig({
        kind: quickMenu.kind,
        issue,
        issues,
        states,
        labels,
        actions,
        codeOf,
        t,
        locale,
      })
    : null

  // Saved on blur, not per keystroke: typing a year passes through valid dates
  // (0002-12-31) that must not be stored. A rejected value snaps back.
  const saveDate = async (
    field: 'startDate' | 'dueDate',
    input: HTMLInputElement,
  ) => {
    const value = input.value
    const stored = issue[field] ?? ''
    if (value === stored) return
    if (value !== '' && !isRealIsoDate(value)) {
      input.value = stored
      return
    }
    const saved = await actions.updateIssueFrom(issue.id, () => ({
      [field]: value === '' ? null : value,
    }))
    if (saved === undefined) input.value = stored
  }

  const saveMilestone = (value: string) => {
    const trimmed = value.trim()
    if (trimmed === (issue.milestone ?? '')) return
    void actions.updateIssueFrom(issue.id, () => ({
      milestone: trimmed === '' ? null : trimmed,
    }))
  }

  const addingSub = useRef(false)
  const addSubIssue = async () => {
    const title = subTitle.trim()
    if (title.length === 0 || addingSub.current) return
    addingSub.current = true
    try {
      const created = await actions.createIssue({
        title,
        parentId: issue.id,
      })
      if (created) setSubTitle('')
    } finally {
      addingSub.current = false
    }
  }

  const overdue = isOverdue(issue, today)

  return (
    <IssueCodeProvider codeOf={codeOf}>
      <div className="flex h-full flex-col bg-background">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
          <PhoneNavigatorButton />
          <nav
            aria-label={t('issues.detail.breadcrumb')}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-sm text-muted-foreground"
          >
            <Link
              to="/issues/$boardId"
              params={{ boardId }}
              className="truncate hover:text-foreground"
            >
              {board.name}
            </Link>
            {issue.parentId !== null && issue.parentNumber !== null && (
              <>
                <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <Link
                  to="/issues/$boardId/$issueId"
                  params={{ boardId, issueId: issue.parentId }}
                  className="max-w-60 truncate hover:text-foreground"
                >
                  {codeOf(issue.parentNumber)} {issue.parentTitle}
                </Link>
              </>
            )}
            <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="shrink-0 font-medium whitespace-nowrap text-foreground">
              {codeOf(issue.number)}
            </span>
          </nav>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('issues.detail.previous')}
              disabled={previous === null}
              onClick={() => previous && goTo(previous)}
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('issues.detail.next')}
              disabled={next === null}
              onClick={() => next && goTo(next)}
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t('issues.detail.moreActions')}
                >
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onSelect={() =>
                    void writeClipboard(
                      t,
                      codeOf(issue.number),
                      codeOf(issue.number),
                    )
                  }
                >
                  {t('issues.rowMenu.copyCode', {
                    code: codeOf(issue.number),
                  })}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() =>
                    void writeClipboard(
                      t,
                      agentPromptFor(issue, issues, boardId, codeOf),
                      t('issues.clipboard.agentPrompt'),
                    )
                  }
                >
                  {t('issues.rowMenu.copyPrompt')}
                </DropdownMenuItem>
                {canEdit && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      onSelect={() => setConfirmDelete(true)}
                    >
                      {t('common.delete')}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-auto p-6 lg:flex-row">
          <div className="min-w-0 flex-1 space-y-6">
            <Input
              aria-label={t('issues.detail.titleAria')}
              value={titleField.value}
              maxLength={500}
              disabled={!canEdit}
              onChange={(e) => titleField.change(e.target.value)}
              onBlur={() => void titleField.flush()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void titleField.flush()
                  editorRef.current?.focusStart()
                }
              }}
              className="h-auto border-0 bg-transparent px-0 text-2xl font-semibold shadow-none focus-visible:ring-0 dark:bg-transparent"
            />

            <MarkdownEditor
              ref={editorRef}
              variant="bare"
              value={notesField.value}
              onChange={notesField.change}
              onBlur={() => void notesField.flush()}
              disabled={!canEdit}
              ariaLabel={t('issues.detail.notesAria')}
              placeholder={
                canEdit
                  ? t('issues.detail.notesPlaceholder')
                  : t('issues.detail.noNotes')
              }
              uploadFile={canEdit ? uploadToIssue : undefined}
            />

            <IssueAttachmentStrip
              boardId={boardId}
              issueId={issue.id}
              canEdit={canEdit}
              onInsert={(markdown) => {
                const base = notesField.value
                const separator =
                  base.length === 0 || base.endsWith('\n') ? '' : '\n'
                notesField.change(`${base}${separator}${markdown}`)
              }}
            />

            <section data-testid="issue-sub-issues" className="space-y-2">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">
                  {t('issues.detail.subIssues')}
                  {children.length > 0 && (
                    <span className="ml-2 font-normal text-muted-foreground">
                      {issue.completedChildCount}/{issue.childCount}
                    </span>
                  )}
                </h2>
                {canEdit && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => openQuickMenu('link')}
                  >
                    <Link2 className="h-4 w-4" />
                    {t('issues.detail.linkExisting')}
                  </Button>
                )}
              </div>
              {children.length > 0 && (
                <ul className="divide-y rounded-md border">
                  {children.map((child) => (
                    <li
                      key={child.id}
                      className="flex items-center gap-2 px-3 py-1.5 text-sm"
                    >
                      <StateDot state={child.state} />
                      <Link
                        to="/issues/$boardId/$issueId"
                        params={{ boardId, issueId: child.id }}
                        className="flex min-w-0 flex-1 items-baseline gap-2 hover:underline"
                      >
                        <span className="text-muted-foreground">
                          {codeOf(child.number)}
                        </span>
                        <span
                          className={cn(
                            'truncate',
                            child.state.isCompleted &&
                              'text-muted-foreground line-through',
                          )}
                        >
                          {child.title}
                        </span>
                      </Link>
                      {canEdit && (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-6 w-6"
                          aria-label={t('issues.detail.unlink', {
                            code: codeOf(child.number),
                          })}
                          onClick={() =>
                            void actions.updateIssueFrom(child.id, () => ({
                              parentId: null,
                            }))
                          }
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {canEdit && (
                <Input
                  value={subTitle}
                  maxLength={500}
                  placeholder={t('issues.detail.addSubIssue')}
                  aria-label={t('issues.detail.addSubIssue')}
                  onChange={(e) => setSubTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      void addSubIssue()
                    }
                  }}
                />
              )}
            </section>
          </div>

          <aside
            aria-label={t('issues.detail.properties')}
            className="w-full shrink-0 space-y-4 lg:w-72"
          >
            <RailField label={t('issues.fields.state')}>
              <Select
                value={issue.state.id}
                disabled={!canEdit}
                onValueChange={(stateId) =>
                  void actions.moveIssues([issue.id], stateId)
                }
              >
                <SelectTrigger
                  className="w-full"
                  aria-label={t('issues.fields.state')}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {orderedStates.map((s) => (
                    <SelectItem key={s.id} value={s.id}>
                      {s.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </RailField>

            <RailField label={t('issues.fields.priority')}>
              <Select
                value={String(issue.priority)}
                disabled={!canEdit}
                onValueChange={(value) =>
                  void actions.updateIssueFrom(issue.id, () => ({
                    priority: Number(value),
                  }))
                }
              >
                <SelectTrigger
                  className="w-full"
                  aria-label={t('issues.fields.priority')}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ISSUE_PRIORITY_LABELS.map((label, value) => (
                    <SelectItem key={label} value={String(value)}>
                      {priorityText(t, value)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </RailField>

            <RailField label={t('issues.fields.labels')}>
              <button
                ref={labelsButtonRef}
                type="button"
                disabled={!canEdit}
                onClick={() => openQuickMenu('label')}
                aria-label={t('issues.detail.editLabels')}
                className="flex min-h-9 w-full flex-wrap items-center gap-1 rounded-md border px-2 py-1 text-left text-sm disabled:cursor-default"
              >
                {issue.labels.length === 0 ? (
                  <span className="text-muted-foreground">
                    {canEdit
                      ? t('issues.detail.addLabels')
                      : t('issues.detail.noLabels')}
                  </span>
                ) : (
                  issue.labels.map((l) => <LabelChip key={l.id} label={l} />)
                )}
              </button>
            </RailField>

            <RailField
              label={t('issues.fields.milestone')}
              htmlFor="detail-milestone"
            >
              <Input
                key={`milestone-${issue.milestone ?? ''}`}
                id="detail-milestone"
                list="detail-milestone-options"
                defaultValue={issue.milestone ?? ''}
                maxLength={120}
                disabled={!canEdit}
                onBlur={(e) => saveMilestone(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur()
                }}
              />
              <datalist id="detail-milestone-options">
                {milestones.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </RailField>

            <RailField
              label={t('issues.fields.startDate')}
              htmlFor="detail-start"
            >
              <Input
                key={`start-${issue.startDate ?? ''}`}
                id="detail-start"
                type="date"
                defaultValue={issue.startDate ?? ''}
                disabled={!canEdit}
                onBlur={(e) => void saveDate('startDate', e.currentTarget)}
              />
            </RailField>

            <RailField label={t('issues.fields.dueDate')} htmlFor="detail-due">
              <Input
                key={`due-${issue.dueDate ?? ''}`}
                id="detail-due"
                type="date"
                defaultValue={issue.dueDate ?? ''}
                disabled={!canEdit}
                data-overdue={overdue}
                className={cn(overdue && 'border-destructive text-destructive')}
                onBlur={(e) => void saveDate('dueDate', e.currentTarget)}
              />
            </RailField>

            <p className="text-xs text-muted-foreground">
              {issue.source === 'ai'
                ? t('issues.visuals.addedBy', {
                    name: issue.sourceLabel?.trim() || 'AI',
                  })
                : issue.createdByName
                  ? t('issues.visuals.createdBy', {
                      name: issue.createdByName,
                    })
                  : null}
            </p>
          </aside>
        </div>

        {quickMenu !== null && quickMenuConfig !== null && (
          <IssueQuickMenu
            key={quickMenu.kind}
            heading={quickMenuConfig.heading}
            placeholder={quickMenuConfig.placeholder}
            items={quickMenuConfig.items}
            anchor={quickMenu.anchor}
            acceptQuery={quickMenuConfig.acceptQuery}
            multi={quickMenuConfig.multi}
            onPick={quickMenuConfig.onPick}
            onClose={() => setQuickMenu(null)}
          />
        )}

        {creatingSub && (
          <IssueCreateDialog
            states={orderedStates}
            labels={labels}
            milestones={milestones}
            parent={{
              id: issue.id,
              code: codeOf(issue.number),
              title: issue.title,
            }}
            uploadFile={canEdit ? uploadStaged : undefined}
            onCreate={(values) => actions.createIssue(values)}
            onClose={() => setCreatingSub(false)}
          />
        )}

        <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t('issues.detail.deleteTitle')}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t('issues.detail.deleteBody', {
                  issue: `${codeOf(issue.number)} ${issue.title}`,
                })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => {
                  setConfirmDelete(false)
                  // Leave first: once the delete lands this issue no longer exists.
                  void navigate({ to: '/issues/$boardId', params: { boardId } })
                  void actions.deleteIssue(issue.id)
                }}
              >
                {t('common.delete')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </IssueCodeProvider>
  )
}
