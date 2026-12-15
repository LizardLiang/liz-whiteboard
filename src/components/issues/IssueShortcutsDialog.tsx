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

const MOD =
  typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac')
    ? '⌘'
    : 'Ctrl'

interface Shortcut {
  /** Each entry is drawn as its own key cap. */
  keys: Array<string>
  label: string
}

const SECTIONS: Array<{ title: string; shortcuts: Array<Shortcut> }> = [
  {
    title: 'Move around',
    shortcuts: [
      { keys: ['↑'], label: 'Move the cursor up' },
      { keys: ['↓'], label: 'Move the cursor down' },
      { keys: ['Enter'], label: 'Open the issue under the cursor' },
      { keys: ['Esc'], label: 'Clear the selection, then the cursor' },
    ],
  },
  {
    title: 'Change the issue under the cursor',
    shortcuts: [
      { keys: ['S'], label: 'Set state' },
      { keys: ['P'], label: 'Set priority' },
      { keys: ['D'], label: 'Set due date' },
      { keys: ['T'], label: 'Toggle labels' },
      { keys: ['L'], label: 'Link an existing issue as a sub-issue' },
      { keys: ['Shift', 'L'], label: 'Set the parent issue' },
      { keys: [MOD, 'C'], label: 'Copy issue code' },
      { keys: ['Shift', 'C'], label: 'Copy agent prompt' },
    ],
  },
  {
    title: 'Create',
    shortcuts: [
      { keys: ['C'], label: 'New issue' },
      {
        keys: [MOD, 'Shift', 'O'],
        label: 'New sub-issue of the issue under the cursor',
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
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl" aria-label="Keyboard shortcuts">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>
            Shortcuts that act on an issue need a cursor. Press the down arrow
            to place one, or right-click a row to reach the same actions.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 sm:grid-cols-2">
          {SECTIONS.map((section) => (
            <section key={section.title}>
              <p className="mb-1 text-xs font-medium text-muted-foreground">
                {section.title}
              </p>
              <ul className="space-y-1">
                {section.shortcuts.map((s) => (
                  <li
                    key={s.label}
                    className="flex items-center justify-between gap-3 text-sm"
                  >
                    <span>{s.label}</span>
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
