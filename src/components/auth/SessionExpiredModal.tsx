// src/components/auth/SessionExpiredModal.tsx
// Modal shown when a session expires (HTTP 401 or WebSocket session_expired event)

import { useRouter, useRouterState } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { useAuthContext } from './AuthContext'
import { getCurrentUser } from '@/routes/api/auth'
import { isSignInPath } from '@/lib/safe-redirect'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useT } from '@/lib/i18n/use-t'

/**
 * SessionExpiredModal renders a dialog when the user's session has expired.
 * Focus is automatically trapped by the Radix Dialog primitive.
 * Pressing Escape or clicking "Log in again" navigates to /login with redirect param.
 *
 * When the 401 came from two plain session cookies in the browser (a plant that
 * only reaches server-function calls), the user is not timed out: the modal
 * stays closed and the sign-in page says what to clear.
 *
 * Mount this at the root level inside AuthProvider.
 */
export function SessionExpiredModal() {
  const { sessionExpired, dismissSessionExpired } = useAuthContext()
  const router = useRouter()
  const t = useT()
  // A 401 can arrive after the user is already on the sign-in page: a query of
  // the page they left, or a refetch started by logout. The dialog would cover
  // the form, and its button would make /login the page to return to.
  const onSignInPage = useRouterState({
    select: (s) => isSignInPath(s.location.pathname),
  })
  // Asked once per expiry, before the dialog opens, so a cookie conflict never
  // flashes the "inactivity" text.
  const [verdict, setVerdict] = useState<'pending' | 'expired' | 'conflict'>(
    'pending',
  )

  useEffect(() => {
    if (!sessionExpired) {
      setVerdict('pending')
      return undefined
    }
    if (onSignInPage) {
      dismissSessionExpired()
      return undefined
    }
    let cancelled = false
    const decide = async () => {
      // A conflict is the browser's own cookies; another tab may also have
      // signed in since the 401. Ask who the request is now.
      const state = await getCurrentUser()
      if (state && 'user' in state) return 'recovered'
      return state && 'conflict' in state ? 'conflict' : 'expired'
    }
    decide().then(
      (result) => {
        if (cancelled) return
        if (result === 'recovered') {
          setVerdict('pending')
          dismissSessionExpired()
          router.invalidate().catch(() => undefined)
          return
        }
        setVerdict(result)
        if (result !== 'conflict') return
        dismissSessionExpired()
        // The sign-in page asks the same question and shows the message.
        router.navigate({
          to: '/login',
          search: { redirect: window.location.pathname },
        })
      },
      () => {
        if (!cancelled) setVerdict('expired')
      },
    )
    return () => {
      cancelled = true
    }
  }, [sessionExpired, onSignInPage, dismissSessionExpired, router])

  const handleLogin = () => {
    dismissSessionExpired()
    const currentPath =
      typeof window !== 'undefined' ? window.location.pathname : '/'
    router.navigate({
      to: '/login',
      search: { redirect: currentPath },
    })
  }

  return (
    <Dialog
      open={sessionExpired && !onSignInPage && verdict === 'expired'}
      onOpenChange={(open) => !open && handleLogin()}
    >
      <DialogContent
        className="sm:max-w-md"
        onEscapeKeyDown={handleLogin}
        onInteractOutside={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>{t('auth.sessionExpired.title')}</DialogTitle>
          <DialogDescription>
            {t('auth.sessionExpired.description')}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button onClick={handleLogin} className="w-full">
            {t('auth.sessionExpired.action')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
