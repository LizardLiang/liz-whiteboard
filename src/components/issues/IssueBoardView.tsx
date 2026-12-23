// src/components/issues/IssueBoardView.tsx
// The issue board page body: toolbar (tabs, label filter, shortcuts, manage,
// clear done, new issue), the grouped list, the bulk-action bar, the keyboard
// map, and the dialogs and menus those open. Server state arrives as props
// from the route; every write goes through useIssueBoardActions.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { Columns3, HelpCircle, List, Plus } from 'lucide-react'
import { IssueCreateDialog } from './IssueCreateDialog'
import { IssueList } from './IssueList'
import { IssueKanban } from './IssueKanban'
import { IssueManageDialog } from './IssueManageDialog'
import { IssueQuickMenu } from './IssueQuickMenu'
import { IssueRowMenu } from './IssueRowMenu'
import { IssueShortcutsDialog } from './IssueShortcutsDialog'
import { agentPromptFor, writeClipboard } from './copy'
import { IssueCodeProvider, useBoardCodeOf } from './issue-code-context'
import { buildQuickMenuConfig } from './quick-menu-config'
import type { QuickMenuConfig } from './quick-menu-config'
import type { QuickMenuKind } from './IssueQuickMenu'
import type { IssueBoardPageData } from '@/lib/issue-board/server-functions'
import type { IssueRecord } from '@/data/models'
import type { IssueTab, IssueView } from '@/lib/issue-board/list-model'
import { useIssueBoardActions } from '@/hooks/use-issue-board-actions'
import { useIssueUpload } from '@/hooks/use-issue-upload'
import { useI18n } from '@/lib/i18n/use-t'
import { hasMinimumRole } from '@/lib/auth/permissions'
import {
  ISSUE_TABS,
  filterIssues,
  groupIssuesByState,
  loadCollapsed,
  loadView,
  moveCursor,
  nextSelection,
  pruneSelection,
  saveCollapsed,
  saveView,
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
import { PhoneNavigatorButton } from '@/components/layout/BoardChip'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'

const ANY_LABEL = '__any__'

interface Anchor {
  top: number
  bottom: number
  left: number
}

export function IssueBoardView({ data }: { data: IssueBoardPageData }) {
  const { t, locale } = useI18n()
  const { board, states, labels, issues } = data
  const boardId = board.id
  const canEdit = hasMinimumRole(data.viewerRole, 'EDITOR')
  const actions = useIssueBoardActions(boardId)
  const uploadStaged = useIssueUpload(boardId)
  const navigate = useNavigate()
  const codeOf = useBoardCodeOf(board)

  const [tab, setTab] = useState<IssueTab>('all')
  const [labelId, setLabelId] = useState<string | null>(null)
  const [view, setView] = useState<IssueView>(() => loadView(boardId))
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
  // The board shows every column; only the list has collapsible sections.
  const visibleIds = useMemo(
    () => visibleIssueIds(groups, view === 'board' ? new Set() : collapsed),
    [groups, collapsed, view],
  )
  const visibleSet = useMemo(() => new Set(visibleIds), [visibleIds])
  const selected = useMemo(
    () =>
      pruneSelection(
        selectedRaw,
        issues.filter((i) => visibleSet.has(i.id)),
      ),
    [selectedRaw, issues, visibleSet],
  )
  // A collapse, filter or delete can take the cursor's row away.
  const focusedId =
    focusedRaw !== null && visibleSet.has(focusedRaw) ? focusedRaw : null
  const focusedIssue = useMemo(
    () => issues.find((i) => i.id === focusedId) ?? null,
    [issues, focusedId],
  )
  const milestones = useMemo(
    () =>
      [
        ...new Set(
          issues.flatMap((i) => (i.milestone === null ? [] : [i.milestone])),
        ),
      ].sort(),
    [issues],
  )
  const doneCount = useMemo(
    () => issues.filter((i) => i.state.isCompleted).length,
    [issues],
  )

  const changeView = useCallback(
    (next: string) => {
      if (next !== 'list' && next !== 'board') return
      setView(next)
      // Cards have no checkbox, so a selection made in the list must not follow.
      setSelectedRaw(new Set())
      saveView(boardId, next)
    },
    [boardId],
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
        to: '/issues/$boardId/$issueId',
        params: { boardId, issueId: issue.id },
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
      void writeClipboard(t, codeOf(issue.number), codeOf(issue.number)),
    [codeOf, t],
  )
  const copyPrompt = useCallback(
    (issue: IssueRecord) =>
      void writeClipboard(
        t,
        agentPromptFor(issue, issues, boardId, codeOf),
        t('issues.clipboard.agentPrompt'),
      ),
    [issues, boardId, codeOf, t],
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
        case 'l':
          open('link')
          break
        case 'L':
          open('parent')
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
    return buildQuickMenuConfig({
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
  }, [quickMenu, issues, states, labels, actions, codeOf, t, locale])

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
          askDelete([issue.id], `${codeOf(issue.number)} ${issue.title}`)
        }
      />
    ),
    [
      states,
      openIssue,
      rowAnchor,
      copyId,
      copyPrompt,
      actions,
      askDelete,
      codeOf,
    ],
  )

  const selectedIds = [...selected]
  const noMatches = filtered.length === 0

  return (
    <IssueCodeProvider codeOf={codeOf}>
      <div className="flex h-full flex-col bg-background">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
          <div className="flex items-center gap-3">
            <PhoneNavigatorButton />
            <h1 className="text-xl font-semibold">{board.name}</h1>
            {!canEdit && (
              <span className="rounded-full border px-2 py-0.5 text-xs font-medium text-muted-foreground">
                {t('common.readOnly')}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Tabs value={tab} onValueChange={(v) => setTab(v as IssueTab)}>
              <TabsList aria-label={t('issues.board.filterAria')}>
                {ISSUE_TABS.map((item) => (
                  <TabsTrigger key={item.id} value={item.id}>
                    {t(`issues.tabs.${item.id}`)}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
            <ToggleGroup
              type="single"
              value={view}
              onValueChange={changeView}
              aria-label={t('issues.board.viewAria')}
            >
              <ToggleGroupItem
                value="list"
                aria-label={t('issues.board.listViewAria')}
              >
                <List className="h-4 w-4" />
                {t('issues.board.list')}
              </ToggleGroupItem>
              <ToggleGroupItem
                value="board"
                aria-label={t('issues.board.boardViewAria')}
              >
                <Columns3 className="h-4 w-4" />
                {t('issues.board.board')}
              </ToggleGroupItem>
            </ToggleGroup>
            <Select
              value={labelId ?? ANY_LABEL}
              onValueChange={(v) => setLabelId(v === ANY_LABEL ? null : v)}
            >
              <SelectTrigger
                className="w-40"
                aria-label={t('issues.board.filterByLabel')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ANY_LABEL}>
                  {t('issues.board.anyLabel')}
                </SelectItem>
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
              aria-label={t('issues.board.shortcuts')}
              title={t('issues.board.shortcutsHint')}
            >
              <HelpCircle className="h-4 w-4" />
            </Button>
            {canEdit && (
              <Button variant="outline" onClick={() => setManaging(true)}>
                {t('issues.board.manage')}
              </Button>
            )}
            {canEdit && doneCount > 0 && (
              <Button
                variant="outline"
                onClick={() =>
                  askDelete(
                    [],
                    t(
                      doneCount === 1
                        ? 'issues.board.completedOne'
                        : 'issues.board.completedOther',
                      { count: doneCount },
                    ),
                    true,
                  )
                }
              >
                {t('issues.board.clearDone', { count: doneCount })}
              </Button>
            )}
            {canEdit && (
              <Button onClick={() => setCreating({})}>
                <Plus className="h-4 w-4" />
                {t('issues.board.newIssue')}
                <kbd className="ml-1 rounded bg-primary-foreground/20 px-1 text-xs">
                  c
                </kbd>
              </Button>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-auto p-4 pb-20">
          {view === 'board' ? (
            <IssueKanban
              groups={groups}
              issues={issues}
              selected={selected}
              focusedId={focusedId}
              canEdit={canEdit}
              onAdd={(stateId) => setCreating({ stateId })}
              onOpen={openIssue}
              onPointAt={setFocusedRaw}
              onMove={(ids, stateId) => void actions.moveIssues(ids, stateId)}
              renderMenu={renderMenu}
            />
          ) : (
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
          )}
          {issues.length === 0 && (
            <p className="mt-6 text-sm text-muted-foreground">
              {canEdit
                ? t('issues.board.emptyCanEdit')
                : t('issues.board.empty')}
            </p>
          )}
          {issues.length > 0 && noMatches && (
            <p className="mt-6 text-sm text-muted-foreground">
              {t('issues.board.noMatch')}
            </p>
          )}
        </div>

        {canEdit && selected.size > 0 && (
          <div
            className="fixed bottom-4 left-1/2 z-40 flex -translate-x-1/2 items-center gap-2 rounded-lg border bg-popover px-3 py-2 shadow-lg"
            role="region"
            aria-label={t('issues.board.selectionActions')}
          >
            <span className="text-sm">
              {t('issues.board.selected', { count: selected.size })}
            </span>
            <Select
              value=""
              onValueChange={(stateId) => {
                void actions.moveIssues(selectedIds, stateId)
                setSelectedRaw(new Set())
              }}
            >
              <SelectTrigger
                className="w-40"
                aria-label={t('issues.board.moveSelected')}
              >
                <SelectValue placeholder={t('issues.board.moveTo')} />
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
                  t(
                    selectedIds.length === 1
                      ? 'issues.board.selectedOne'
                      : 'issues.board.selectedOther',
                    { count: selectedIds.length },
                  ),
                )
              }
            >
              {t('common.delete')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setSelectedRaw(new Set())}
            >
              {t('issues.board.clearSelection')}
            </Button>
          </div>
        )}

        {creating !== null && (
          <IssueCreateDialog
            key={`new-${creating.stateId ?? 'default'}-${creating.parent?.id ?? 'top'}`}
            states={[...states].sort((a, b) => a.position - b.position)}
            labels={labels}
            milestones={milestones}
            defaultStateId={creating.stateId}
            parent={
              creating.parent && {
                id: creating.parent.id,
                code: codeOf(creating.parent.number),
                title: creating.parent.title,
              }
            }
            uploadFile={canEdit ? uploadStaged : undefined}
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
            boardKey={board.key}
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
              <AlertDialogTitle>
                {t('issues.board.deleteTitle')}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t('issues.board.deleteBody', {
                  what: confirmDelete?.description ?? '',
                })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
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
                {t('common.delete')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </IssueCodeProvider>
  )
}
