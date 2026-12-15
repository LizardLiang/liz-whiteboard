// src/hooks/use-autosave-field.ts
// A text field that saves itself: edits show at once, the save fires 600 ms
// after the last keystroke or on blur, and a field with an unsaved edit keeps
// the user's draft even when the stored value changes underneath it (another
// user's save, a refetch). The draft ends only when its own save succeeds.

import { useCallback, useEffect, useRef, useState } from 'react'

export const AUTOSAVE_DELAY_MS = 600

export function useAutosaveField(options: {
  /** The value as stored. */
  stored: string
  /** Persist a value; resolve true when it was stored. */
  save: (value: string) => Promise<boolean>
  delay?: number
}) {
  const { stored, delay = AUTOSAVE_DELAY_MS } = options
  // null = no unsaved edit; the field shows the stored value.
  const [draft, setDraft] = useState<string | null>(null)
  const latest = useRef<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const saveRef = useRef(options.save)
  useEffect(() => {
    saveRef.current = options.save
  })

  const hasPending = () => latest.current !== null
  // Saves run one after another, so an older save cannot land after a newer one.
  const chain = useRef<Promise<unknown>>(Promise.resolve())

  const flush = useCallback(async () => {
    clearTimeout(timer.current)
    const sent = latest.current
    if (sent === null) return
    // Taken off the queue before the save starts, so a blur that lands while
    // this save is still in flight cannot send the same edit a second time.
    latest.current = null
    const run = chain.current.then(() => saveRef.current(sent))
    chain.current = run.catch(() => false)
    const ok = await run
    if (ok) {
      // Only the edit that was sent ends here; a newer keystroke keeps its draft.
      setDraft((current) => (current === sent ? null : current))
    } else if (!hasPending()) {
      // Not stored: queue it again so the next blur or edit retries it.
      latest.current = sent
    }
  }, [])

  const change = useCallback(
    (next: string) => {
      latest.current = next
      setDraft(next)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => void flush(), delay)
    },
    [delay, flush],
  )

  // Leaving the page saves what is pending instead of dropping it.
  useEffect(
    () => () => {
      clearTimeout(timer.current)
      const pending = latest.current
      if (pending !== null) void saveRef.current(pending)
    },
    [],
  )

  return {
    value: draft ?? stored,
    dirty: draft !== null,
    change,
    flush,
  }
}
