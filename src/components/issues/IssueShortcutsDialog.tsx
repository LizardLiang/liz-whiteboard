// src/components/issues/IssueShortcutsDialog.tsx
// The `?` cheat sheet. Every list binding is invisible until something says it
// exists, and a row of hints in the toolbar would crowd out the filters.

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useT } from '@/lib/i18n/use-t'

const MOD =
  typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac')
    ? '⌘'
    : 'Ctrl'

interface Shortcut {
  /** Each entry is drawn as its own key cap. */
  keys: Array<string>
  /** Key under `issues.shortcuts`. */
  label: string
}

const SECTIONS: Array<{ title: string; shortcuts: Array<Shortcut> }> = [
  {
    title: 'moveSection',
    shortcuts: [
      { keys: ['↑'], label: 'cursorUp' },
      { keys: ['↓'], label: 'cursorDown' },
      { keys: ['Enter'], label: 'openIssue' },
      { keys: ['Esc'], label: 'escape' },
    ],
  },
  {
    title: 'changeSection',
    shortcuts: [
      { keys: ['S'], label: 'setState' },
      { keys: ['P'], label: 'setPriority' },
      { keys: ['D'], label: 'setDue' },
      { keys: ['T'], label: 'toggleLabels' },
      { keys: ['L'], label: 'link' },
      { keys: ['Shift', 'L'], label: 'parent' },
      { keys: [MOD, 'C'], label: 'copyCode' },
      { keys: ['Shift', 'C'], label: 'copyPrompt' },
    ],
  },
  {
    title: 'createSection',
    shortcuts: [
      { keys: ['C'], label: 'newIssue' },
      {
        keys: [MOD, 'Shift', 'O'],
        label: 'newSubIssue',
      },
    ],
  },
]

export function IssueShortcutsDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const t = useT()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-xl"
        aria-label={t('issues.board.shortcuts')}
      >
        <DialogHeader>
          <DialogTitle>{t('issues.board.shortcuts')}</DialogTitle>
          <DialogDescription>
            {t('issues.shortcuts.description')}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 sm:grid-cols-2">
          {SECTIONS.map((section) => (
            <section key={section.title}>
              <p className="mb-1 text-xs font-medium text-muted-foreground">
                {t(`issues.shortcuts.${section.title}`)}
              </p>
              <ul className="space-y-1">
                {section.shortcuts.map((s) => (
                  <li
                    key={s.label}
                    className="flex items-center justify-between gap-3 text-sm"
                  >
                    <span>{t(`issues.shortcuts.${s.label}`)}</span>
                    <span className="flex shrink-0 gap-1">
                      {s.keys.map((k) => (
                        <kbd
                          key={k}
                          className="rounded border bg-muted px-1.5 py-0.5 text-xs"
                        >
                          {k}
                        </kbd>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
