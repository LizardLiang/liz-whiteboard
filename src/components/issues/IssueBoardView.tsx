// src/components/issues/IssueBoardView.tsx
// The issue board page body: toolbar (tabs, label filter, shortcuts, manage,
// clear done, new issue), the grouped list, the bulk-action bar, the keyboard
// map, and the dialogs and menus those open. Server state arrives as props
// from the route; every write goes through useIssueBoardActions.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'
import { HelpCircle, Plus } from 'lucide-react'
import { IssueCreateDialog } from './IssueCreateDialog'
import { IssueList } from './IssueList'
import { IssueManageDialog } from './IssueManageDialog'
import { IssueQuickMenu } from './IssueQuickMenu'
import { IssueRowMenu } from './IssueRowMenu'
import { IssueShortcutsDialog } from './IssueShortcutsDialog'
import type {
  QuickMenuItem,
  QuickMenuKind,
  QuickMenuProps,
} from './IssueQuickMenu'
import type { IssueBoardPageData } from '@/lib/issue-board/server-functions'
import type { IssueRecord } from '@/data/models'
import type { IssueTab } from '@/lib/issue-board/list-model'
import { useIssueBoardActions } from '@/hooks/use-issue-board-actions'
import { hasMinimumRole } from '@/lib/auth/permissions'
import {
  formatIssueAgentPrompt,
  formatIssueId,
} from '@/lib/issue-board/clipboard'
import {
  ISSUE_PRIORITY_LABELS,
  ISSUE_TABS,
  filterIssues,
  groupIssuesByState,
  isRealIsoDate,
  isoPlusDays,
  loadCollapsed,
  moveCursor,
  nextSelection,
  pruneSelection,
  saveCollapsed,
  visibleIssueIds,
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'

const ANY_LABEL = '__any__'

type QuickMenuConfig = Omit<QuickMenuProps, 'anchor' | 'onClose'>

interface Anchor {
  top: number
  bottom: number
  left: number
}

function formatDay(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  })
}

async function writeClipboard(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(`Copied ${what}`)
  } catch {
    toast.error('Copy failed')
  }
}

export function IssueBoardView({ data }: { data: IssueBoardPageData }) {
  const { board, states, labels, issues } = data
  const boardId = board.id
  const canEdit = hasMinimumRole(data.viewerRole, 'EDITOR')
  const actions = useIssueBoardActions(boardId)
  const navigate = useNavigate()

  const [tab, setTab] = useState<IssueTab>('all')
  const [labelId, setLabelId] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<Set<string>>(() =>
    loadCollapsed(boardId),
  )
  const [focusedRaw, setFocusedRaw] = useState<string | null>(null)
  const [selectedRaw, setSelectedRaw] = useState<Set<string>>(new Set())
  const [anchorId, setAnchorId] = useState<string | null>(null)
  const [creating, setCreating] = useState<{
    stateId?: string
    parent?: { id: string; number: number; title: string }
  } | null>(null)
  const [managing, setManaging] = useState(false)
  const [showingShortcuts, setShowingShortcuts] = useState(false)
  const [quickMenu, setQuickMenu] = useState<{
    kind: QuickMenuKind
    issueId: string
    anchor: Anchor
  } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<{
    ids: Array<string>
    description: string
    clearDone?: boolean
  } | null>(null)

  const filtered = useMemo(
    () => filterIssues(issues, { tab, labelId }),
    [issues, tab, labelId],
  )
  const groups = useMemo(
    () => groupIssuesByState(filtered, states),
    [filtered, states],
  )
  const visibleIds = useMemo(
    () => visibleIssueIds(groups, collapsed),
    [groups, collapsed],
  )
  const selected = useMemo(
    () =>
      pruneSelection(
        selectedRaw,
        issues.filter((i) => visibleIds.includes(i.id)),
      ),
    [selectedRaw, issues, visibleIds],
  )
  // A collapse, filter or delete can take the cursor's row away.
  const focusedId =
    focusedRaw !== null && visibleIds.includes(focusedRaw) ? focusedRaw : null
  const focusedIssue = useMemo(
    () => issues.find((i) => i.id === focusedId) ?? null,
    [issues, focusedId],
  )
  const doneCount = useMemo(
    () => issues.filter((i) => i.state.isCompleted).length,
    [issues],
  )

  const toggleCollapsed = useCallback(
    (stateId: string) => {
      setCollapsed((prev) => {
        const next = new Set(prev)
        if (next.has(stateId)) next.delete(stateId)
        else next.add(stateId)
        saveCollapsed(boardId, next)
        return next
      })
    },
    [boardId],
  )
  const expandGroup = useCallback(
    (stateId: string) => {
      setCollapsed((prev) => {
        if (!prev.has(stateId)) return prev
        const next = new Set(prev)
        next.delete(stateId)
        saveCollapsed(boardId, next)
        return next
      })
    },
    [boardId],
  )

  const openIssue = useCallback(
    (issue: IssueRecord) =>
      void navigate({
        to: '/issues/$boardId/$number',
        params: { boardId, number: String(issue.number) },
      }),
    [navigate, boardId],
  )

  const rowAnchor = useCallback((id: string): Anchor => {
    const rect = document
      .querySelector(`[data-issue-row="${id}"]`)
      ?.getBoundingClientRect()
    if (rect === undefined) return { top: 120, bottom: 148, left: 160 }
    return { top: rect.top, bottom: rect.bottom, left: rect.left + 56 }
  }, [])

  const toggleSelect = useCallback(
    (id: string, shiftKey: boolean) => {
      setSelectedRaw((prev) =>
        nextSelection(prev, visibleIds, anchorId, id, shiftKey),
      )
      setAnchorId(id)
    },
    [visibleIds, anchorId],
  )

  const copyId = useCallback(
    (issue: IssueRecord) =>
      void writeClipboard(
        formatIssueId(issue.number),
        formatIssueId(issue.number),
      ),
    [],
  )
  const copyPrompt = useCallback(
    (issue: IssueRecord) => {
      const parent =
        issue.parentId !== null && issue.parentNumber !== null
          ? { number: issue.parentNumber, title: issue.parentTitle ?? '' }
          : null
      const children = issues
        .filter((i) => i.parentId === issue.id)
        .map((i) => ({
          number: i.number,
          title: i.title,
          stateLabel: i.state.label,
          isCompleted: i.state.isCompleted,
        }))
      void writeClipboard(
        formatIssueAgentPrompt(issue, boardId, parent, children),
        'agent prompt',
      )
    },
    [issues, boardId],
  )

  const askDelete = useCallback(
    (ids: Array<string>, description: string, clearDone = false) =>
      setConfirmDelete({ ids, description, clearDone }),
    [],
  )

  // ---- Keyboard map ----
  // Attached once and read through a ref: re-subscribing on every render leaves
  // a window where a key is handled by the previous closure.
  const dialogOpen =
    creating !== null ||
    managing ||
    showingShortcuts ||
    quickMenu !== null ||
    confirmDelete !== null
  const keymap = useRef({
    dialogOpen,
    canEdit,
    focusedIssue,
    selectedSize: selected.size,
    visibleIds,
    openIssue,
    rowAnchor,
    copyId,
    copyPrompt,
  })
  useEffect(() => {
    keymap.current = {
      dialogOpen,
      canEdit,
      focusedIssue,
      selectedSize: selected.size,
      visibleIds,
      openIssue,
      rowAnchor,
      copyId,
      copyPrompt,
    }
  })

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      // A menu or dialog that already dealt with this key (Radix dismiss) owns it.
      if (event.defaultPrevented) return
      const k = keymap.current
      const target = event.target as HTMLElement | null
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
        if (k.canEdit && k.focusedIssue !== null) {
          setCreating({
            parent: {
              id: k.focusedIssue.id,
              number: k.focusedIssue.number,
              title: k.focusedIssue.title,
            },
          })
        }
        return
      }

      if (
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'c'
      ) {
        if (event.repeat) return
        // A live text selection keeps the browser's own copy.
        const selection = window.getSelection()
        if (selection !== null && !selection.isCollapsed) return
        event.preventDefault()
        if (k.focusedIssue !== null) k.copyId(k.focusedIssue)
        return
      }

      if (event.metaKey || event.ctrlKey || event.altKey) return

      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        // Read the rendered order rather than a closure over it.
        const ids = [...document.querySelectorAll('[data-issue-row]')].map(
          (el) => el.getAttribute('data-issue-row') ?? '',
        )
        setFocusedRaw((current) => moveCursor(ids, current, delta))
        return
      }

      // Enter and letters belong to a focused button, tab or select, not the list.
      if (
        event.key !== 'Escape' &&
        target?.closest(
          'button, a, [role=tab], [role=combobox], [role=checkbox], [role=menuitem]',
        )
      ) {
        return
      }

      if (event.key === 'c') {
        event.preventDefault()
        if (k.canEdit) setCreating({})
        return
      }
      if (event.key === '?') {
        event.preventDefault()
        setShowingShortcuts(true)
        return
      }
      if (event.key === 'Escape') {
        if (k.selectedSize > 0) setSelectedRaw(new Set())
        else setFocusedRaw(null)
        return
      }

      const issue = k.focusedIssue
      if (issue === null) return
      const open = (kind: QuickMenuKind) => {
        event.preventDefault()
        if (k.canEdit) {
          setQuickMenu({
            kind,
            issueId: issue.id,
            anchor: k.rowAnchor(issue.id),
          })
        }
      }
      switch (event.key) {
        case 's':
          open('state')
          break
        case 'p':
          open('priority')
          break
        case 'd':
          open('due')
          break
        case 't':
          open('label')
          break
        case 'C':
          if (event.repeat) return
          event.preventDefault()
          k.copyPrompt(issue)
          break
        case 'Enter':
          event.preventDefault()
          k.openIssue(issue)
          break
        default:
          break
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  // ---- Quick menu content ----
  const quickMenuConfig = useMemo<QuickMenuConfig | null>(() => {
    if (quickMenu === null) return null
    const issue = issues.find((i) => i.id === quickMenu.issueId)
    if (!issue) return null
    const { kind } = quickMenu

    if (kind === 'state') {
      return {
        heading: 'Move to state',
        placeholder: 'Change state to...',
        items: [...states]
          .sort((a, b) => a.position - b.position)
          .map<QuickMenuItem>((s) => ({
            value: s.id,
            label: s.label,
            color: s.color,
            current: s.id === issue.state.id,
          })),
        onPick: (value: string) => void actions.moveIssues([issue.id], value),
      }
    }

    if (kind === 'priority') {
      return {
        heading: 'Set priority',
        placeholder: 'Set priority to...',
        items: ISSUE_PRIORITY_LABELS.map<QuickMenuItem>((label, value) => ({
          value: String(value),
          label,
          current: value === issue.priority,
        })),
        onPick: (value: string) =>
          void actions.updateIssue(issue.id, { priority: Number(value) }),
      }
    }

    if (kind === 'due') {
      const items: Array<QuickMenuItem> = [
        { label: 'Today', iso: isoPlusDays(0) },
        { label: 'Tomorrow', iso: isoPlusDays(1) },
        { label: 'Next week', iso: isoPlusDays(7) },
      ].map(({ label, iso }) => ({
        value: iso,
        label,
        hint: formatDay(iso),
        current: issue.dueDate === iso,
      }))
      items.push({
        value: '',
        label: 'No due date',
        current: issue.dueDate === null,
      })
      return {
        heading: 'Set due date',
        placeholder: 'Or type YYYY-MM-DD',
        items,
        acceptQuery: (query: string): QuickMenuItem | null =>
          isRealIsoDate(query)
            ? { value: query, label: query, hint: formatDay(query) }
            : null,
        onPick: (value: string) =>
          void actions.updateIssue(issue.id, {
            dueDate: value.length > 0 ? value : null,
          }),
      }
    }

    const attached = new Set(issue.labels.map((l) => l.id))
    return {
      heading: 'Toggle labels',
      placeholder: 'Filter, or name a new one',
      multi: true,
      items: labels.map<QuickMenuItem>((l) => ({
        value: l.id,
        label: l.name,
        color: l.color,
        current: attached.has(l.id),
      })),
      // Typing an unlisted name creates the label and attaches it in one step.
      acceptQuery: (query: string): QuickMenuItem | null => ({
        value: `new:${query}`,
        label: `Create "${query}"`,
        hint: 'New',
      }),
      onPick: (value: string) => {
        const current = issues.find((i) => i.id === issue.id) ?? issue
        const ids = current.labels.map((l) => l.id)
        if (value.startsWith('new:')) {
          void actions.createLabel(value.slice(4)).then((created) => {
            if (created) {
              void actions.updateIssue(issue.id, {
                labelIds: [...ids, created.id],
              })
            }
          })
          return
        }
        void actions.updateIssue(issue.id, {
          labelIds: ids.includes(value)
            ? ids.filter((id) => id !== value)
            : [...ids, value],
        })
      },
    }
  }, [quickMenu, issues, states, labels, actions])

  const renderMenu = useCallback(
    (issue: IssueRecord) => (
      <IssueRowMenu
        issue={issue}
        states={[...states].sort((a, b) => a.position - b.position)}
        onOpen={() => openIssue(issue)}
        onQuickMenu={(kind) =>
          setQuickMenu({ kind, issueId: issue.id, anchor: rowAnchor(issue.id) })
        }
        onCopyId={() => copyId(issue)}
        onCopyPrompt={() => copyPrompt(issue)}
        onAddSubIssue={() =>
          setCreating({
            parent: { id: issue.id, number: issue.number, title: issue.title },
          })
        }
        onClearParent={() =>
          void actions.updateIssue(issue.id, { parentId: null })
        }
        onSetState={(stateId) => void actions.moveIssues([issue.id], stateId)}
        onDelete={() =>
          askDelete([issue.id], `#${issue.number} ${issue.title}`)
        }
      />
    ),
    [states, openIssue, rowAnchor, copyId, copyPrompt, actions, askDelete],
  )

  const selectedIds = [...selected]
  const noMatches = filtered.length === 0

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
        <div className="flex items-center gap-3">
          <h1 className="text-xl font-semibold">{board.name}</h1>
          {!canEdit && (
            <span className="rounded-full border px-2 py-0.5 text-xs font-medium text-muted-foreground">
              Read-only
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Tabs value={tab} onValueChange={(v) => setTab(v as IssueTab)}>
            <TabsList aria-label="Issue filter">
              {ISSUE_TABS.map((t) => (
                <TabsTrigger key={t.id} value={t.id}>
                  {t.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <Select
            value={labelId ?? ANY_LABEL}
            onValueChange={(v) => setLabelId(v === ANY_LABEL ? null : v)}
          >
            <SelectTrigger className="w-40" aria-label="Filter by label">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY_LABEL}>Any label</SelectItem>
              {labels.map((l) => (
                <SelectItem key={l.id} value={l.id}>
                  {l.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setShowingShortcuts(true)}
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts (?)"
          >
            <HelpCircle className="h-4 w-4" />
          </Button>
          {canEdit && (
            <Button variant="outline" onClick={() => setManaging(true)}>
              Manage
            </Button>
          )}
          {canEdit && doneCount > 0 && (
            <Button
              variant="outline"
              onClick={() =>
                askDelete(
                  [],
                  `${doneCount} completed issue${doneCount === 1 ? '' : 's'}`,
                  true,
                )
              }
            >
              Clear {doneCount} done
            </Button>
          )}
          {canEdit && (
            <Button onClick={() => setCreating({})}>
              <Plus className="h-4 w-4" />
              New issue
              <kbd className="ml-1 rounded bg-primary-foreground/20 px-1 text-xs">
                c
              </kbd>
            </Button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-auto p-4 pb-20">
        <IssueList
          groups={groups}
          issues={issues}
          collapsed={collapsed}
          selected={selected}
          focusedId={focusedId}
          canEdit={canEdit}
          onToggleCollapsed={toggleCollapsed}
          onExpand={expandGroup}
          onAdd={(stateId) => setCreating({ stateId })}
          onToggleSelect={toggleSelect}
          onOpen={openIssue}
          onPointAt={setFocusedRaw}
          onMove={(ids, stateId) => void actions.moveIssues(ids, stateId)}
          renderMenu={renderMenu}
        />
        {issues.length === 0 && (
          <p className="mt-6 text-sm text-muted-foreground">
            {canEdit
              ? 'No issues yet — press c or click New issue'
              : 'No issues yet'}
          </p>
        )}
        {issues.length > 0 && noMatches && (
          <p className="mt-6 text-sm text-muted-foreground">
            No issues match this filter.
          </p>
        )}
      </div>

      {canEdit && selected.size > 0 && (
        <div
          className="fixed bottom-4 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-lg border bg-popover px-3 py-2 shadow-lg"
          role="region"
          aria-label="Selection actions"
        >
          <span className="text-sm">{selected.size} selected</span>
          <Select
            value=""
            onValueChange={(stateId) => {
              void actions.moveIssues(selectedIds, stateId)
              setSelectedRaw(new Set())
            }}
          >
            <SelectTrigger className="w-40" aria-label="Move selected to state">
              <SelectValue placeholder="Move to..." />
            </SelectTrigger>
            <SelectContent>
              {[...states]
                .sort((a, b) => a.position - b.position)
                .map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.label}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
          <Button
            variant="destructive"
            size="sm"
            onClick={() =>
              askDelete(
                selectedIds,
                `${selectedIds.length} selected issue${selectedIds.length === 1 ? '' : 's'}`,
              )
            }
          >
            Delete
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setSelectedRaw(new Set())}
          >
            Clear
          </Button>
        </div>
      )}

      {creating !== null && (
        <IssueCreateDialog
          key={`new-${creating.stateId ?? 'default'}-${creating.parent?.id ?? 'top'}`}
          states={[...states].sort((a, b) => a.position - b.position)}
          defaultStateId={creating.stateId}
          parent={creating.parent}
          onCreate={(values) => actions.createIssue(values)}
          onClose={() => setCreating(null)}
        />
      )}

      <IssueShortcutsDialog
        open={showingShortcuts}
        onOpenChange={setShowingShortcuts}
      />

      {canEdit && (
        <IssueManageDialog
          open={managing}
          onOpenChange={setManaging}
          states={states}
          labels={labels}
          actions={actions}
        />
      )}

      {quickMenu !== null && quickMenuConfig !== null && (
        <IssueQuickMenu
          key={`${quickMenu.kind}-${quickMenu.issueId}`}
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

      <AlertDialog
        open={confirmDelete !== null}
        onOpenChange={(open) => !open && setConfirmDelete(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete issues?</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmDelete?.description} will be deleted. Sub-issues of a
              deleted issue become top-level issues. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const pending = confirmDelete
                setConfirmDelete(null)
                if (!pending) return
                if (pending.clearDone) void actions.clearCompleted()
                else if (pending.ids.length === 1)
                  void actions.deleteIssue(pending.ids[0])
                else void actions.deleteIssues(pending.ids)
                setSelectedRaw(new Set())
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
