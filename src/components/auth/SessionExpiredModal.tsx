// src/components/auth/SessionExpiredModal.tsx
// Modal shown when a session expires (HTTP 401 or WebSocket session_expired event)

import { useRouter } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { useAuthContext } from './AuthContext'
import { getCurrentUser, getSessionCookieConflict } from '@/routes/api/auth'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'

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
    let cancelled = false
    const decide = async () => {
      // The first failing call already asked the browser to drop the extra
      // cookie (see settleSessionCookies), so a plant that is gone leaves the
      // user's own session working: ask who the request is now.
      const conflict = await getSessionCookieConflict()
      const state = await getCurrentUser()
      if (state && 'user' in state) return 'recovered'
      return conflict ? 'conflict' : 'expired'
    }
    decide().then(
      (result) => {
        if (cancelled) return
        if (result === 'recovered') {
          dismissSessionExpired()
          router.invalidate().catch(() => undefined)
          return
        }
        setVerdict(result)
        if (result !== 'conflict') return
        dismissSessionExpired()
        // The sign-in page asks the same question and shows the message.
        if (window.location.pathname !== '/login') {
          router.navigate({
            to: '/login',
            search: { redirect: window.location.pathname },
          })
        }
      },
      () => {
        if (!cancelled) setVerdict('expired')
      },
    )
    return () => {
      cancelled = true
    }
  }, [sessionExpired, dismissSessionExpired, router])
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
      open={sessionExpired && verdict === 'expired'}
      onOpenChange={(open) => !open && handleLogin()}
    >
      <DialogContent
        className="sm:max-w-md"
        onEscapeKeyDown={handleLogin}
        onInteractOutside={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>Your session has expired</DialogTitle>
          <DialogDescription>
            You have been logged out due to inactivity. Please log in again to
            continue.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button onClick={handleLogin} className="w-full">
            Log in again
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
