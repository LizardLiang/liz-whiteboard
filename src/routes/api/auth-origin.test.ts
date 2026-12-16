// src/routes/api/auth-origin.test.ts
// The REAL register/login/logout server functions refuse a foreign
// Origin with 403 before they read or write anything, and set the right cookie
// name for the Origin's scheme. Only the TanStack request context is mocked.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getRequest, getResponseHeaders } from '@tanstack/react-start/server'
import { loginUser, logoutUser, registerUser } from './auth'
import { requireAuth } from '@/lib/auth/middleware'
import { db } from '@/db'
import { makeUser, resetDb } from '@/test/db-helpers'
import { hashPassword } from '@/lib/auth/password'
import { createUserSession } from '@/lib/auth/session'

vi.mock('@tanstack/react-start/server', () => ({
  getRequest: vi.fn(),
  getResponseHeaders: vi.fn(),
}))

let responseHeaders = new Headers()
/** The Set-Cookie values the server function put on its response. */
const setCookies = () => responseHeaders.getSetCookie()

function countSessionsFor(userId: string): number {
  return Number(
    (
      db
        .prepare('SELECT count(*) AS c FROM "Session" WHERE "userId" = ?')
        .get(userId) as { c: number }
    ).c,
  )
}

const asRequest = (headers: Record<string, string>) =>
  new Request('http://app.example/_serverFn/x', { method: 'POST', headers })

async function refusal(call: () => Promise<unknown>): Promise<number | null> {
  try {
    await call()
    return null
  } catch (thrown) {
    return thrown instanceof Response ? thrown.status : -1
  }
}

beforeEach(() => {
  resetDb()
  vi.clearAllMocks()
  responseHeaders = new Headers()
  vi.mocked(getResponseHeaders).mockImplementation(
    () => responseHeaders as never,
  )
  vi.stubEnv('NODE_ENV', 'production')
  vi.stubEnv('APP_BASE_URL', '')
  vi.stubEnv('CLIENT_URL', '')
  vi.stubEnv('TRUST_PROXY', '')
})

describe('Origin check on the cookie-setting server functions', () => {
  const evil = { origin: 'http://evil.test', host: 'app.example' }

  it('login with Origin http://evil.test is 403: no cookie, no session', async () => {
    const user = makeUser({
      email: 'a@example.com',
      passwordHash: await hashPassword('secure123'),
    })
    vi.mocked(getRequest).mockReturnValue(asRequest(evil))
    const status = await refusal(() =>
      loginUser({
        data: {
          email: 'a@example.com',
          password: 'secure123',
          rememberMe: false,
        },
      }),
    )
    expect(status).toBe(403)
    expect(setCookies()).toEqual([])
    expect(countSessionsFor(user.id)).toBe(0)
  })

  it('register with a foreign Origin is 403 and creates no user', async () => {
    vi.mocked(getRequest).mockReturnValue(asRequest(evil))
    const status = await refusal(() =>
      registerUser({
        data: {
          username: 'mallory',
          email: 'm@example.com',
          password: 'secure123',
          confirmPassword: 'secure123',
        } as never,
      }),
    )
    expect(status).toBe(403)
    expect(setCookies()).toEqual([])
  })

  it('logout with a foreign Origin is 403 and keeps the session', async () => {
    const user = makeUser({ email: 'a@example.com' })
    const { token } = await createUserSession(user.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({ ...evil, cookie: `session_token=${token}` }),
    )
    expect(await refusal(() => logoutUser())).toBe(403)
    expect(setCookies()).toEqual([])
    expect(countSessionsFor(user.id)).toBe(1)
  })

  it("login from the app's own origin works and sets a plain cookie over http", async () => {
    makeUser({
      email: 'a@example.com',
      passwordHash: await hashPassword('secure123'),
    })
    vi.mocked(getRequest).mockReturnValue(
      asRequest({ origin: 'http://app.example', host: 'app.example' }),
    )
    await loginUser({
      data: {
        email: 'a@example.com',
        password: 'secure123',
        rememberMe: false,
      },
    })
    expect(setCookies()).toEqual([
      expect.stringMatching(/^session_token=[0-9a-f]{64};(?!.*Secure)/),
    ])
  })

  it('login over an https Origin sets __Host-session_token with Secure', async () => {
    vi.stubEnv('CLIENT_URL', 'https://board.example.com')
    makeUser({
      email: 'a@example.com',
      passwordHash: await hashPassword('secure123'),
    })
    vi.mocked(getRequest).mockReturnValue(
      asRequest({ origin: 'https://board.example.com', host: 'app:3000' }),
    )
    await loginUser({
      data: { email: 'a@example.com', password: 'secure123', rememberMe: true },
    })
    expect(setCookies()).toEqual([
      expect.stringMatching(/^__Host-session_token=[0-9a-f]{64};.*; Secure$/),
    ])
  })

  it('logout over https clears both cookie names and ends the session', async () => {
    vi.stubEnv('CLIENT_URL', 'https://board.example.com')
    const user = makeUser({ email: 'a@example.com' })
    const { token } = await createUserSession(user.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        origin: 'https://board.example.com',
        host: 'app:3000',
        cookie: `__Host-session_token=${token}`,
      }),
    )
    await logoutUser()
    expect(countSessionsFor(user.id)).toBe(0)
    expect(setCookies()).toEqual([
      expect.stringMatching(/^__Host-session_token=;.*Max-Age=0; Secure$/),
      expect.stringMatching(/^session_token=;.*Max-Age=0; Secure$/),
    ])
  })
})

/** What requireAuth hands a handler: the user id, or the 401 object. */
const whoAmI = requireAuth(({ user }) => Promise.resolve(user.id))

describe('a plain session_token over https is never a credential', () => {
  const https = { origin: 'https://board.example.com', host: 'app:3000' }
  beforeEach(() => {
    vi.stubEnv('CLIENT_URL', 'https://board.example.com')
  })

  it('a server function: a planted plain cookie is not signed in; it is cleared and its session ended', async () => {
    const attacker = makeUser({ email: 'attacker@example.com' })
    const { token } = await createUserSession(attacker.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({ ...https, cookie: `session_token=${token}` }),
    )
    expect(await whoAmI({ data: undefined })).toEqual({
      error: 'UNAUTHORIZED',
      status: 401,
    })
    expect(setCookies()).toEqual([
      expect.stringMatching(/^session_token=;.*Max-Age=0; Secure$/),
    ])
    expect(countSessionsFor(attacker.id)).toBe(0)
  })

  it('a server function: the __Host- user stays themself beside a planted plain cookie', async () => {
    const victim = makeUser({ email: 'victim@example.com' })
    const attacker = makeUser({ email: 'attacker@example.com' })
    const own = await createUserSession(victim.id, false)
    const planted = await createUserSession(attacker.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        ...https,
        cookie: `session_token=${planted.token}; __Host-session_token=${own.token}`,
      }),
    )
    expect(await whoAmI({ data: undefined })).toBe(victim.id)
    expect(countSessionsFor(attacker.id)).toBe(0)
    expect(countSessionsFor(victim.id)).toBe(1)
  })

  it('a server function: a plain cookie over plain http keeps working and sends no Set-Cookie', async () => {
    const lan = makeUser({ email: 'lan@example.com' })
    const { token } = await createUserSession(lan.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        origin: 'http://192.168.1.20:3000',
        host: '192.168.1.20:3000',
        cookie: `session_token=${token}`,
      }),
    )
    expect(await whoAmI({ data: undefined })).toBe(lan.id)
    expect(setCookies()).toEqual([])
  })

  it('login over https clears a stale plain cookie and sets only the __Host- one', async () => {
    const user = makeUser({
      email: 'a@example.com',
      passwordHash: await hashPassword('secure123'),
    })
    const stale = await createUserSession(user.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({ ...https, cookie: `session_token=${stale.token}` }),
    )
    await loginUser({
      data: {
        email: 'a@example.com',
        password: 'secure123',
        rememberMe: false,
      },
    })
    expect(setCookies()).toEqual([
      expect.stringMatching(/^session_token=;.*Max-Age=0; Secure$/),
      expect.stringMatching(/^__Host-session_token=[0-9a-f]{64};.*; Secure$/),
    ])
    expect(countSessionsFor(user.id)).toBe(1)
  })
})
