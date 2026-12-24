import {
  HeadContent,
  Scripts,
  createRootRouteWithContext,
  redirect,
  useRouterState,
} from '@tanstack/react-router'
import { TanStackRouterDevtoolsPanel } from '@tanstack/react-router-devtools'
import { TanStackDevtools } from '@tanstack/react-devtools'

import { Header } from '../components/layout/Header'
import { Sidebar } from '../components/layout/Sidebar'
import { ThemeProvider } from '../hooks/use-theme'
import { useZenMode } from '../hooks/use-zen-mode'
import { useNavigatorPin } from '../hooks/use-navigator-pin'
import { useIsPhone } from '../hooks/use-is-phone'
import { Toaster } from '../components/ui/sonner'
import { AuthProvider } from '../components/auth/AuthContext'
import { SessionExpiredModal } from '../components/auth/SessionExpiredModal'

import TanStackQueryDevtools from '../integrations/tanstack-query/devtools'

import appCss from '../styles.css?url'

import { getCurrentUser } from './api/auth'
import type { QueryClient } from '@tanstack/react-query'
import type { Locale } from '@/lib/i18n/resolve-locale'
import { I18nProvider } from '@/lib/i18n/I18nProvider'
import { useI18n } from '@/lib/i18n/use-t'
import { resolveLocale } from '@/lib/i18n/get-locale'
import { translate } from '@/lib/i18n/translate'

interface MyRouterContext {
  queryClient: QueryClient
  user?: { id: string; username: string; email: string }
  locale?: Locale
}

// Routes that do not require authentication
// '/invite' is public because invite links are designed to be opened by
// logged-out visitors (see src/routes/invite.$token.tsx) — the landing page
// itself does its own client-side getCurrentUser check to decide whether to
// show sign-in/register CTAs or an "Accept invite" button. Actually
// redeeming the invite still requires auth (enforced server-side by
// redeemInvite's requireAuth wrapper).
// '/share' is public (GH #109) — read-only whiteboard share links are
// designed to be opened by anyone holding the URL, with no session at all
// (see src/routes/share.$token.tsx). Unlike '/invite', there is no
// authenticated follow-up action on this route; it only ever reads via the
// unauthenticated getSharedWhiteboard server fn.
// '/canvas-share' needs its own entry rather than riding on '/share': these
// are matched with startsWith, and '/canvas-share/<token>' does not start
// with '/share'. Without it a public canvas link bounces the visitor to
// /login — which looks exactly like a broken link rather than a missing
// allowlist entry.
// '/render/' pages are opened by the MCP server's headless browser with a
// signed 60-second render token in the path; the token is the credential.
// '/signup' is public: a signup link is opened straight from an email by a
// visitor with no account yet. '/register' also covers /register/check-email.
// '/forgot-password' and '/reset-password' are public — a
// logged-out visitor who forgot their password has no session to check, and
// a reset link is designed to be opened straight from an email.
const PUBLIC_PATHS = [
  '/login',
  '/register',
  '/signup',
  '/invite',
  '/share',
  '/canvas-share',
  '/render/',
  '/forgot-password',
  '/reset-password',
]

export const Route = createRootRouteWithContext<MyRouterContext>()({
  head: () => ({
    meta: [
      {
        charSet: 'utf-8',
      },
      {
        name: 'viewport',
        content: 'width=device-width, initial-scale=1',
      },
    ],
    links: [
      {
        rel: 'stylesheet',
        href: appCss,
      },
      { rel: 'icon', href: '/favicon.ico', sizes: 'any' },
      { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' },
      { rel: 'manifest', href: '/manifest.json' },
    ],
  }),

  beforeLoad: async ({ location }) => {
    // Resolve the language first: public routes return early below and still
    // need it. Server reads cookie then Accept-Language; client reads
    // document.cookie then navigator.languages.
    const locale = await resolveLocale()

    // Allow public routes without auth
    if (PUBLIC_PATHS.some((p) => location.pathname.startsWith(p))) {
      return { locale }
    }

    // Check current session
    const result = await getCurrentUser()
    // `{ conflict: true }` is signed out too; the sign-in page says why.
    if (!result || !('user' in result)) {
      throw redirect({
        to: '/login',
        search: { redirect: location.pathname },
      })
    }

    return { user: result.user, locale }
  },

  shellComponent: RootDocument,
})

function RootDocument({ children }: { children: React.ReactNode }) {
  const { locale = 'en' } = Route.useRouteContext()
  return (
    <I18nProvider initialLocale={locale}>
      <RootHtml>{children}</RootHtml>
    </I18nProvider>
  )
}

// Reads the live locale from the provider, so the picker updates the tab title
// and lang attribute too, not only the route-context value from beforeLoad.
function RootHtml({ children }: { children: React.ReactNode }) {
  const { locale } = useI18n()
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const isPublicRoute = PUBLIC_PATHS.some((p) => pathname.startsWith(p))
  const { isZenMode } = useZenMode()
  const { isPinned, setPinned } = useNavigatorPin()
  const isPhone = useIsPhone()
  // Boards give the whole area to the canvas, and so do issue pages on a phone:
  // the navigator is a drawer opened from the page unless the user pins it.
  const isIssueRoute = pathname.startsWith('/issues/')
  const isBoardRoute =
    pathname.startsWith('/whiteboard/') ||
    pathname.startsWith('/canvas/') ||
    (isIssueRoute && isPhone)

  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        <title>{translate(locale, 'meta.title')}</title>
        <HeadContent />
      </head>
      <body>
        <ThemeProvider>
          <AuthProvider>
            {isPublicRoute ? (
              // Public routes: render content only (no header/sidebar)
              <main>{children}</main>
            ) : isZenMode ? (
              // Zen mode: hide the global shell, canvas fills the viewport
              <main className="h-screen overflow-auto">{children}</main>
            ) : (
              // Authenticated routes: render full shell
              <div className="flex h-screen flex-col">
                <Header />
                <div className="flex flex-1 overflow-hidden">
                  {!isBoardRoute || isPinned ? (
                    // The server cannot know the width, so an issue page's
                    // navigator is hidden by CSS on a phone until it does.
                    <div
                      className={
                        isIssueRoute && !isPinned
                          ? 'contents max-md:hidden'
                          : 'contents'
                      }
                    >
                      <Sidebar
                        onUnpin={
                          isBoardRoute ? () => setPinned(false) : undefined
                        }
                      />
                    </div>
                  ) : null}
                  <main className="flex-1 overflow-auto">{children}</main>
                </div>
              </div>
            )}
            <SessionExpiredModal />
            <Toaster />
            {/* The e2e servers hide it: its badge covers whatever a page has in
                that corner, and no production page has it. */}
            {import.meta.env.DEV && !import.meta.env.VITE_HIDE_DEVTOOLS && (
              <TanStackDevtools
                config={{
                  position: 'bottom-right',
                }}
                plugins={[
                  {
                    name: 'Tanstack Router',
                    render: <TanStackRouterDevtoolsPanel />,
                  },
                  TanStackQueryDevtools,
                ]}
              />
            )}
          </AuthProvider>
        </ThemeProvider>
        <Scripts />
      </body>
    </html>
  )
}
