// @vitest-environment jsdom
// src/components/layout/Header.test.tsx

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { toast } from 'sonner'
import { Header } from './Header'
import type { Locale } from '@/lib/i18n/resolve-locale'
import { I18nProvider } from '@/lib/i18n/I18nProvider'
import { originRefusedMessage } from '@/lib/auth/errors'
import { logoutUser } from '@/routes/api/auth'

vi.mock('@/routes/api/auth', () => ({ logoutUser: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('../../hooks/use-theme', () => ({
  useTheme: () => ({ resolvedTheme: 'light', toggleTheme: vi.fn() }),
}))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
  useRouter: () => ({ navigate: vi.fn() }),
}))
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ clear: vi.fn() }),
}))

vi.stubGlobal('__APP_VERSION__', '0.0.0')

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

function logOut(locale: Locale, name: string) {
  render(
    <I18nProvider initialLocale={locale}>
      <Header />
    </I18nProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name }))
}

describe('Header: a logout that does not happen is reported in the chosen language', () => {
  it.each([
    [
      'en',
      'Log out',
      'Logout failed. You are still signed in; please try again.',
    ],
    ['zh-TW', '登出', '登出失敗。您仍為登入狀態，請再試一次。'],
  ] as const)('%s: the call fails', async (locale, button, message) => {
    vi.mocked(logoutUser).mockRejectedValue(new Error('network'))
    logOut(locale, button)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message))
  })

  it('zh-TW: the server refuses the origin', async () => {
    vi.mocked(logoutUser).mockResolvedValue({
      success: false,
      error: 'ORIGIN_REFUSED',
      message: originRefusedMessage('evil.test'),
    } as never)
    logOut('zh-TW', '登出')
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(vi.mocked(toast.error).mock.calls[0][0]).toContain(
      '此伺服器不接受從 evil.test 登入',
    )
  })
})
