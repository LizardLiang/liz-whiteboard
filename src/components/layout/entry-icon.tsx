// src/components/layout/entry-icon.tsx
// Distinct icon per tree entry type (folder / whiteboard / canvas / issues)

import { Folder, ListChecks, PenTool, Table2 } from 'lucide-react'
import type { TreeEntryType } from './board-tree'
import { useT } from '@/lib/i18n/use-t'

const ICON = {
  folder: Folder,
  whiteboard: Table2,
  canvas: PenTool,
  issues: ListChecks,
} satisfies Record<TreeEntryType, typeof Folder>

export function EntryIcon({ type }: { type: TreeEntryType }) {
  const Icon = ICON[type]
  const t = useT()
  return (
    <>
      <Icon aria-hidden="true" data-entry-type={type} />
      <span className="sr-only">{t(`issues.entryType.${type}`)}: </span>
    </>
  )
}
