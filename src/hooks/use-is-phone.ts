// src/hooks/use-is-phone.ts
// Whether the window is narrower than Tailwind's `md` breakpoint.

import { useSyncExternalStore } from 'react'

const PHONE_QUERY = '(max-width: 767.98px)'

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
