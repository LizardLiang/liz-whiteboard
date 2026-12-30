// @vitest-environment jsdom
// src/components/auth/SessionExpiredModal.verdict.test.tsx
// The modal asks the server once (getCurrentUser) and reads the answer:
// a user = recovered, { conflict } = the cookie message on /login, null = expired.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { SessionExpiredModal } from './SessionExpiredModal'

const getCurrentUser = vi.fn()
const dismiss = vi.fn()
const navigate = vi.fn()
const invalidate = vi.fn(() => Promise.resolve())

vi.mock('@/routes/api/auth', () => ({
  getCurrentUser: () => getCurrentUser(),
}))
vi.mock('./AuthContext', () => ({
  useAuthContext: () => ({
    sessionExpired: true,
    dismissSessionExpired: dismiss,
  }),
}))
const router = { navigate, invalidate }
let pathname = '/'
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => router,
  useRouterState: ({
    select,
  }: {
    select: (s: { location: { pathname: string } }) => unknown
  }) => select({ location: { pathname } }),
}))

beforeEach(() => {
  vi.clearAllMocks()
  pathname = '/'
})

describe('SessionExpiredModal: one server call decides', () => {
  it('opens the expiry dialog when nobody is signed in', async () => {
    getCurrentUser.mockResolvedValue(null)
    render(<SessionExpiredModal />)
    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeTruthy()
    })
    expect(getCurrentUser).toHaveBeenCalledTimes(1)
    expect(navigate).not.toHaveBeenCalled()
  })

  it('sends a cookie conflict to /login without the expiry dialog', async () => {
    getCurrentUser.mockResolvedValue({ conflict: true })
    render(<SessionExpiredModal />)
    await waitFor(() => {
      expect(navigate).toHaveBeenCalled()
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(getCurrentUser).toHaveBeenCalledTimes(1)
  })

  it.each(['/login', '/register'])(
    'on %s dismisses the expiry and never opens',
    (path) => {
      pathname = path
      getCurrentUser.mockResolvedValue(null)
      render(<SessionExpiredModal />)
      expect(dismiss).toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(getCurrentUser).not.toHaveBeenCalled()
      expect(navigate).not.toHaveBeenCalled()
    },
  )

  it('recovers when another tab signed in', async () => {
    getCurrentUser.mockResolvedValue({ user: { id: 'u1' } })
    render(<SessionExpiredModal />)
    await waitFor(() => {
      expect(invalidate).toHaveBeenCalled()
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(getCurrentUser).toHaveBeenCalledTimes(1)
  })
})
