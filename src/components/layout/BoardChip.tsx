// src/components/layout/BoardChip.tsx
// Floating top-left chip on board routes: navigator button, breadcrumb, status

import { useMemo } from 'react'
import { BreadcrumbPicker } from './BreadcrumbPicker'
import { findBoardTrail } from './board-tree'
import { useProjectTree } from './use-tree-navigation'
import type { ReactNode } from 'react'
import type { ConnectionState } from '@/hooks/use-collaboration'
import { NavigatorDrawer } from '@/components/layout/NavigatorDrawer'
import { useNavigatorPin } from '@/hooks/use-navigator-pin'
import { useIsPhone } from '@/hooks/use-is-phone'
import { cn } from '@/lib/utils'
import { useT } from '@/lib/i18n/use-t'

interface BoardChipProps {
  boardId: string
  boardName: string
  /** Omit when the board surface shows its own connection status. */
  connectionState?: ConnectionState
  /** Extra controls shown at the chip's right edge. */
  trailing?: ReactNode
  className?: string
}

const CONNECTION_LABEL_KEY = {
  connected: 'layout.connection.connected',
  connecting: 'layout.connection.connecting',
  disconnected: 'layout.connection.disconnected',
} as const satisfies Record<ConnectionState, string>

const CONNECTION_DOT: Record<ConnectionState, string> = {
  connected: 'bg-green-500',
  connecting: 'bg-yellow-500',
  disconnected: 'bg-red-500',
}

export function BoardChip({
  boardId,
  boardName,
  connectionState,
  trailing,
  className,
}: BoardChipProps) {
  const t = useT()
  const { isPinned } = useNavigatorPin()
  const projects = useProjectTree()

  const ancestors = useMemo(
    () => findBoardTrail(projects, boardId)?.segments ?? [],
    [projects, boardId],
  )

  return (
    <div
      className={cn(
        'absolute left-3 top-3 z-10 flex max-w-[calc(100%-1.5rem)] items-center gap-1 rounded-md border bg-background/90 px-1.5 py-1 shadow-sm backdrop-blur-sm',
        className,
      )}
      data-testid="board-chip"
    >
      {!isPinned && <NavigatorDrawer />}
      <div className="flex min-w-0 items-center gap-1 px-1 text-sm">
        {ancestors.map((segment) => (
          <span
            key={`${segment.type}-${segment.id}`}
            className="hidden items-center md:inline-flex"
          >
            <BreadcrumbPicker
              segment={segment}
              projects={projects}
              currentBoardId={boardId}
            />
            <span aria-hidden="true" className="pl-1 text-muted-foreground">
              /
            </span>
          </span>
        ))}
        <h1 className="truncate font-semibold">{boardName}</h1>
      </div>
      {connectionState && (
        <span
          role="status"
          className={cn(
            'mx-1 h-2 w-2 shrink-0 rounded-full',
            CONNECTION_DOT[connectionState],
          )}
          title={t(CONNECTION_LABEL_KEY[connectionState])}
          aria-label={t(CONNECTION_LABEL_KEY[connectionState])}
        />
      )}
      {trailing}
    </div>
  )
}

/**
 * Navigator button for board states that have no chip (loading, access denied,
 * not found). The parent must be positioned.
 */
export function BoardNavFallback() {
  const { isPinned } = useNavigatorPin()
  if (isPinned) return null
  return (
    <div className="absolute left-3 top-3 z-10 rounded-md border bg-background/90 p-1 shadow-sm">
      <NavigatorDrawer />
    </div>
  )
}

/**
 * Navigator button for issue pages, which give up the docked navigator only on
 * a phone.
 */
export function PhoneNavigatorButton({ className }: { className?: string }) {
  const isPhone = useIsPhone()
  const { isPinned } = useNavigatorPin()
  if (!isPhone || isPinned) return null
  return (
    <div className={cn('shrink-0', className)}>
      <NavigatorDrawer />
    </div>
  )
}
