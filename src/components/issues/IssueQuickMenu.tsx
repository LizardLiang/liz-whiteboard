// src/components/issues/IssueQuickMenu.tsx
// The single-key menu (state, priority, due date, labels): a shadcn Command in
// a Popover hung off a point on screen. Type to filter, arrows to move, Enter
// to pick, Escape to dismiss. In multi mode (labels) a pick keeps it open.

import { useState } from 'react'
import { Check } from 'lucide-react'
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { useT } from '@/lib/i18n/use-t'

export type QuickMenuKind =
  'state' | 'priority' | 'due' | 'label' | 'link' | 'parent'

export interface QuickMenuItem {
  /** Stable per menu; handed back to `onPick`. */
  value: string
  label: string
  /** Drawn as a dot before the label. */
  color?: string
  /** Right-aligned detail, e.g. the date a relative option resolves to. */
  hint?: string
  /** Marked as the current value. */
  current?: boolean
}

export interface QuickMenuProps {
  heading: string
  items: Array<QuickMenuItem>
  anchor: { top: number; bottom: number; left: number }
  placeholder?: string
  /**
   * Offer the typed query itself as a row when it matches nothing listed: how
   * a new label name or a typed YYYY-MM-DD gets in. Null rejects the query.
   */
  acceptQuery?: (query: string) => QuickMenuItem | null
  /** Toggle mode: a pick leaves the menu open. */
  multi?: boolean
  onPick: (value: string) => void
  onClose: () => void
}

export function IssueQuickMenu(props: QuickMenuProps) {
  const { heading, items, anchor, acceptQuery, multi = false } = props
  const [query, setQuery] = useState('')
  const t = useT()

  const trimmed = query.trim()
  const fromQuery =
    acceptQuery !== undefined &&
    trimmed.length > 0 &&
    !items.some((i) => i.label.toLowerCase() === trimmed.toLowerCase())
      ? acceptQuery(trimmed)
      : null

  const pick = (value: string) => {
    props.onPick(value)
    if (multi) setQuery('')
    else props.onClose()
  }

  return (
    <Popover open onOpenChange={(open) => !open && props.onClose()}>
      <PopoverAnchor asChild>
        <span
          aria-hidden="true"
          style={{
            position: 'fixed',
            top: anchor.bottom,
            left: anchor.left,
            width: 1,
            height: 1,
          }}
        />
      </PopoverAnchor>
      <PopoverContent
        align="start"
        className="w-64 p-0"
        aria-label={heading}
        data-testid="issue-quick-menu"
      >
        <p className="px-3 pt-2 text-xs font-medium text-muted-foreground">
          {heading}
        </p>
        <Command>
          <CommandInput
            value={query}
            onValueChange={setQuery}
            placeholder={props.placeholder ?? t('issues.quick.typeToFilter')}
            aria-label={heading}
          />
          <CommandList label={t('issues.quick.suggestions')}>
            <CommandEmpty>{t('issues.quick.nothingMatches')}</CommandEmpty>
            {fromQuery !== null && (
              <CommandItem
                key={`q-${fromQuery.value}`}
                value={fromQuery.label}
                forceMount
                onSelect={() => pick(fromQuery.value)}
              >
                <span>{fromQuery.label}</span>
                {fromQuery.hint !== undefined && (
                  <span className="ml-auto text-xs text-muted-foreground">
                    {fromQuery.hint}
                  </span>
                )}
              </CommandItem>
            )}
            {items.map((item) => (
              <CommandItem
                key={item.value}
                value={item.label}
                onSelect={() => pick(item.value)}
              >
                {item.color !== undefined && (
                  <span
                    className="h-2.5 w-2.5 shrink-0 rounded-full"
                    style={{ background: item.color }}
                    aria-hidden="true"
                  />
                )}
                <span className="truncate">{item.label}</span>
                {item.hint !== undefined && (
                  <span className="ml-auto text-xs text-muted-foreground">
                    {item.hint}
                  </span>
                )}
                {item.current === true && (
                  <Check
                    className={item.hint === undefined ? 'ml-auto' : ''}
                    aria-label={t(
                      multi ? 'issues.quick.attached' : 'issues.quick.current',
                    )}
                  />
                )}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
