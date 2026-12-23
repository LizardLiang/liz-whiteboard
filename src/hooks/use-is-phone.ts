// src/hooks/use-is-phone.ts
// Whether the window is narrower than Tailwind's `md` breakpoint.

import { useSyncExternalStore } from 'react'

// The same condition as `max-md:`, in rem so both follow the browser font size.
const PHONE_QUERY = '(width < 48rem)'

function query(): MediaQueryList | null {
  return typeof window.matchMedia === 'function'
    ? window.matchMedia(PHONE_QUERY)
    : null
}

function subscribe(listener: () => void): () => void {
  const media = query()
  media?.addEventListener('change', listener)
  return () => media?.removeEventListener('change', listener)
}

/** False on the server and during hydration, which do not know the width. */
export function useIsPhone(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => query()?.matches ?? false,
    () => false,
  )
}
