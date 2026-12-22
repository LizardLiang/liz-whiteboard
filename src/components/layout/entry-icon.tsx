// src/components/layout/entry-icon.tsx
// Distinct icon per tree entry type (folder / whiteboard / canvas / issues)

import { Folder, ListChecks, PenTool, Table2 } from 'lucide-react'
import type { TreeEntryType } from './board-tree'

const LABEL: Record<TreeEntryType, string> = {
  folder: 'Folder',
  whiteboard: 'Whiteboard',
  canvas: 'Canvas',
  issues: 'Issue board',
}

const ICON = {
  folder: Folder,
  whiteboard: Table2,
  canvas: PenTool,
  issues: ListChecks,
} satisfies Record<TreeEntryType, typeof Folder>

export function EntryIcon({ type }: { type: TreeEntryType }) {
  const Icon = ICON[type]
  return (
    <>
      <Icon aria-hidden="true" data-entry-type={type} />
      <span className="sr-only">{LABEL[type]}: </span>
    </>
  )
}
