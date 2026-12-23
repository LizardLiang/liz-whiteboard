// src/components/navigator/use-dialog-opening.ts
// Tells one opening of a dialog from the next, for a request that finishes
// after its dialog was closed and opened again.

import { useRef } from 'react'

/** A ref whose number goes up each time `open` turns true again. */
export function useDialogOpening(open: boolean) {
  const opening = useRef(0)
  const wasOpen = useRef(open)
  if (open && !wasOpen.current) opening.current += 1
  wasOpen.current = open
  return opening
}
