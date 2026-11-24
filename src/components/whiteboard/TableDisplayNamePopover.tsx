/**
 * TableDisplayNamePopover — popover for a table's 中文名稱 (displayName), the
 * table-definition export's 中文檔案名稱. Same popover style as the table note;
 * the value saves on blur through the table:update pipeline.
 */

import { useEffect, useRef, useState } from 'react'
import { Languages } from 'lucide-react'
import { MAX_DISPLAY_NAME_LENGTH } from '@/data/schema'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { Input } from '@/components/ui/input'
import { useT } from '@/lib/i18n/use-t'

interface TableDisplayNamePopoverProps {
  displayName: string | null
  onSave: (displayName: string) => void
}

export function TableDisplayNamePopover({
  displayName,
  onSave,
}: TableDisplayNamePopoverProps) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState(displayName ?? '')
  // Value when the input was last synced; only a move away from it is saved.
  const baseline = useRef(value)
  const latest = useRef({ value, onSave })
  latest.current = { value, onSave }

  useEffect(() => {
    if (open) return
    baseline.current = displayName ?? ''
    setValue(baseline.current)
  }, [displayName, open])

  const flushRef = useRef(() => {})
  flushRef.current = () => {
    const { value: current, onSave: save } = latest.current
    if (current === baseline.current) return
    baseline.current = current
    save(current)
  }
  const commit = () => flushRef.current()

  // Zoom-out or Focus view unmounts the popover without a blur.
  useEffect(() => () => flushRef.current(), [])

  // Closing (Escape, outside click) unmounts the input without a blur.
  const handleOpenChange = (next: boolean) => {
    if (!next) commit()
    setOpen(next)
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t('whiteboard.tableDisplayName.edit')}
          title={t('whiteboard.tableDisplayName.title')}
          data-testid="table-display-name-trigger"
          className="nodrag nowheel table-note-btn"
          onClick={(e) => e.stopPropagation()}
          style={{
            opacity: displayName || open ? 0.8 : 0,
            flexShrink: 0,
            background: 'none',
            border: 'none',
            cursor: 'pointer',
            padding: '2px',
            color: displayName
              ? 'var(--rf-edge-stroke-selected, #6366f1)'
              : 'var(--rf-table-header-text)',
            transition: 'opacity 0.1s',
            lineHeight: 1,
            display: 'flex',
            alignItems: 'center',
          }}
        >
          <Languages size={14} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="right"
        align="start"
        className="w-64 p-3"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <Input
          aria-label={t('whiteboard.tableDisplayName.edit')}
          data-testid="table-display-name-input"
          placeholder={t('whiteboard.tableDisplayName.placeholder')}
          value={value}
          maxLength={MAX_DISPLAY_NAME_LENGTH}
          className="h-8 text-xs"
          autoFocus
          onChange={(e) =>
            setValue(e.target.value.slice(0, MAX_DISPLAY_NAME_LENGTH))
          }
          onBlur={commit}
          onKeyDown={(e) => {
            e.stopPropagation()
            if (e.key === 'Enter') e.currentTarget.blur()
          }}
        />
      </PopoverContent>
    </Popover>
  )
}
