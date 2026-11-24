/**
 * ColumnDetailsPopover — popover for the table-definition fields of a column:
 * 中文名稱 (displayName), 長度 (length), 初始值 (defaultValue), 代碼檔 (codeTable).
 * Modelled on ColumnNotePopover: the trigger sits beside the note button as a
 * flex sibling, so it never covers the row text. Blur and close save the changed fields as one patch.
 */

import { useEffect, useId, useRef, useState } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import type { Column } from '@/data/models'
import type { TranslationKey } from '@/lib/i18n/locales/en'
import {
  MAX_CODE_TABLE_LENGTH,
  MAX_COLUMN_LENGTH_TEXT,
  MAX_DEFAULT_VALUE_LENGTH,
  MAX_DISPLAY_NAME_LENGTH,
} from '@/data/schema'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { Input } from '@/components/ui/input'
import { useT } from '@/lib/i18n/use-t'

export type ColumnDetailsField =
  'displayName' | 'length' | 'defaultValue' | 'codeTable'

export type ColumnDetailsPatch = Partial<Record<ColumnDetailsField, string>>

interface ColumnDetailsPopoverProps {
  column: Pick<Column, ColumnDetailsField>
  onSave: (patch: ColumnDetailsPatch) => void
}

const FIELDS: ReadonlyArray<{
  key: ColumnDetailsField
  max: number
  labelKey: TranslationKey
}> = [
  {
    key: 'displayName',
    max: MAX_DISPLAY_NAME_LENGTH,
    labelKey: 'whiteboard.column.details.displayName',
  },
  {
    key: 'length',
    max: MAX_COLUMN_LENGTH_TEXT,
    labelKey: 'whiteboard.column.details.length',
  },
  {
    key: 'defaultValue',
    max: MAX_DEFAULT_VALUE_LENGTH,
    labelKey: 'whiteboard.column.details.defaultValue',
  },
  {
    key: 'codeTable',
    max: MAX_CODE_TABLE_LENGTH,
    labelKey: 'whiteboard.column.details.codeTable',
  },
]

function readValues(
  column: Pick<Column, ColumnDetailsField>,
): Record<ColumnDetailsField, string> {
  return {
    displayName: column.displayName ?? '',
    length: column.length ?? '',
    defaultValue: column.defaultValue ?? '',
    codeTable: column.codeTable ?? '',
  }
}

export function ColumnDetailsPopover({
  column,
  onSave,
}: ColumnDetailsPopoverProps) {
  const t = useT()
  const idBase = useId()
  const [open, setOpen] = useState(false)
  const [values, setValues] = useState(() => readValues(column))
  // Values as they were when the inputs were last synced; a field is dirty
  // only when the user moved it away from this snapshot.
  const baseline = useRef(values)
  const latest = useRef({ values, onSave })
  latest.current = { values, onSave }

  // Inbound real-time edits refresh the inputs while the popover is closed.
  const { displayName, length, defaultValue, codeTable } = column
  useEffect(() => {
    if (open) return
    const next = readValues({ displayName, length, defaultValue, codeTable })
    baseline.current = next
    setValues(next)
  }, [displayName, length, defaultValue, codeTable, open])

  const hasDetails = FIELDS.some(({ key }) => Boolean(column[key]))

  // Sends every dirty field as one patch, then moves the snapshot forward so
  // the same edit is never sent twice.
  const flushRef = useRef(() => {})
  flushRef.current = () => {
    const { values: current, onSave: save } = latest.current
    const patch: ColumnDetailsPatch = {}
    for (const { key } of FIELDS) {
      if (current[key] !== baseline.current[key]) patch[key] = current[key]
    }
    if (Object.keys(patch).length === 0) return
    baseline.current = { ...baseline.current, ...patch }
    save(patch)
  }

  // Zoom-out swaps the row and unmounts the popover without a blur.
  useEffect(() => () => flushRef.current(), [])

  // Closing (Escape, outside click) unmounts the inputs without a blur, so
  // flush every changed field here.
  const handleOpenChange = (next: boolean) => {
    if (!next) flushRef.current()
    setOpen(next)
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t('whiteboard.column.editDetails')}
          data-testid="column-details-trigger"
          className="nodrag nowheel column-note-btn"
          onClick={(e) => e.stopPropagation()}
          style={{
            opacity: hasDetails || open ? 0.8 : 0,
            flexShrink: 0,
            background: 'none',
            border: 'none',
            cursor: 'pointer',
            padding: '2px',
            color: hasDetails
              ? 'var(--rf-edge-stroke-selected, #6366f1)'
              : 'var(--rf-table-text)',
            transition: 'opacity 0.1s',
            lineHeight: 1,
            display: 'flex',
            alignItems: 'center',
          }}
        >
          <SlidersHorizontal size={13} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="right"
        align="start"
        className="w-64 p-3"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="flex flex-col gap-2">
          {FIELDS.map(({ key, max, labelKey }) => (
            <div key={key} className="flex flex-col gap-1">
              <label
                htmlFor={`${idBase}-${key}`}
                className="text-xs text-muted-foreground"
              >
                {t(labelKey)}
              </label>
              <Input
                id={`${idBase}-${key}`}
                data-testid={`column-details-${key}`}
                value={values[key]}
                maxLength={max}
                className="h-8 text-xs"
                autoFocus={key === 'displayName'}
                onChange={(e) =>
                  setValues((prev) => ({
                    ...prev,
                    [key]: e.target.value.slice(0, max),
                  }))
                }
                onBlur={() => flushRef.current()}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (e.key === 'Enter') e.currentTarget.blur()
                }}
              />
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}
