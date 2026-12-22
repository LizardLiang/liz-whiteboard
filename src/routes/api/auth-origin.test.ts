// src/routes/api/auth-origin.test.ts
// The REAL register/login/logout server functions refuse a foreign
// Origin with 403 before they read or write anything, and set the right cookie
// name for the Origin's scheme. Only the TanStack request context is mocked.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { appendResponseHeader, getRequest } from '@tanstack/react-start/server'
import { completeSignup, loginUser, logoutUser, registerUser } from './auth'
import { getSignupTokenState, tryCreateSignupToken } from '@/data/signup-token'
import { generateOpaqueToken, hashOpaqueToken } from '@/lib/auth/opaque-token'
import { requireAuth } from '@/lib/auth/middleware'
import { db } from '@/db'
import { makeUser, resetDb } from '@/test/db-helpers'
import * as passwords from '@/lib/auth/password'
import { createUserSession, validateSessionToken } from '@/lib/auth/session'
import { SETTLE_FAILED, currentUserState } from '@/lib/auth/cookies'
import * as sessionData from '@/data/session'

// createServerFn needs the Start runtime; this stand-in runs validator then
// handler in process, so each test calls the real handler body.
vi.mock('@tanstack/react-start', () => ({
  createServerFn: () => {
    let validate: (data: unknown) => unknown = (data) => data
    const builder = {
      validator(fn: (data: unknown) => unknown) {
        validate = fn
        return builder
      },
      handler(fn: (input: { data: unknown }) => unknown) {
        return async (input?: { data: unknown }) =>
          fn({ data: validate(input?.data) })
      },
    }
    return builder
  },
}))

vi.mock('@tanstack/react-start/server', () => ({
  getRequest: vi.fn(),
  appendResponseHeader: vi.fn(),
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

/** True when the server function answered that it refused the Origin. */
async function refused(call: () => Promise<unknown>): Promise<boolean> {
  const result = await call()
  return (result as { error?: string } | null)?.error === 'ORIGIN_REFUSED'
}

/** A live emailed signup link, and the form a browser sends with it. */
function signupForm(email: string) {
  const token = generateOpaqueToken()
  tryCreateSignupToken({
    email,
    username: 'newbie',
    redirectTo: null,
    tokenHash: hashOpaqueToken(token),
    voided: false,
  })
  return {
    token,
    username: 'newbie',
    password: 'secure123',
    confirmPassword: 'secure123',
  }
}
const findSignupTokenState = (token: string) =>
  getSignupTokenState(hashOpaqueToken(token)).state

beforeEach(() => {
  resetDb()
  vi.clearAllMocks()
  responseHeaders = new Headers()
  vi.mocked(appendResponseHeader).mockImplementation((name, value) =>
    responseHeaders.append(name, value as string),
  )
  vi.stubEnv('NODE_ENV', 'production')
  // The deployment lists the https host users open and two plain-http hosts.
  vi.stubEnv('APP_BASE_URL', 'https://board.example.com')
  vi.stubEnv('CLIENT_URL', 'http://app.example,http://192.168.1.20:3000')
  vi.stubEnv('TRUSTED_PROXY_IPS', '')
})

describe('Origin check on the cookie-setting server functions', () => {
  const evil = { origin: 'http://evil.test', host: 'app.example' }

  it('login with Origin http://evil.test is refused with a message: no cookie, no session', async () => {
    const user = makeUser({
      email: 'a@example.com',
      passwordHash: await passwords.hashPassword('secure123'),
    })
    vi.mocked(getRequest).mockReturnValue(asRequest(evil))
    const wasRefused = await refused(() =>
      loginUser({
        data: {
          email: 'a@example.com',
          password: 'secure123',
          rememberMe: false,
        },
      }),
    )
    expect(wasRefused).toBe(true)
    expect(setCookies()).toEqual([])
    expect(countSessionsFor(user.id)).toBe(0)
  })

  it('register with a foreign Origin is refused with a message and creates no user', async () => {
    vi.mocked(getRequest).mockReturnValue(asRequest(evil))
    const wasRefused = await refused(() =>
      registerUser({
        data: {
          username: 'mallory',
          email: 'm@example.com',
          password: 'secure123',
          confirmPassword: 'secure123',
        },
      }),
    )
    expect(wasRefused).toBe(true)
    expect(setCookies()).toEqual([])
    expect(
      db.prepare('SELECT 1 FROM "User" WHERE "email" = ?').get('m@example.com'),
    ).toBeUndefined()
  })

  it('Foreign origin on sign-up completion', async () => {
    const form = signupForm('m@example.com')
    vi.mocked(getRequest).mockReturnValue(asRequest(evil))
    expect(await refused(() => completeSignup({ data: form }))).toBe(true)
    expect(setCookies()).toEqual([])
    expect(await findSignupTokenState(form.token)).toBe('valid')
    expect(
      db.prepare('SELECT 1 FROM "User" WHERE "email" = ?').get('m@example.com'),
    ).toBeUndefined()
  })

  it('logout with a foreign Origin is refused with a message and keeps the session', async () => {
    const user = makeUser({ email: 'a@example.com' })
    const { token } = await createUserSession(user.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({ ...evil, cookie: `session_token=${token}` }),
    )
    expect(await refused(() => logoutUser())).toBe(true)
    expect(setCookies()).toEqual([])
    expect(countSessionsFor(user.id)).toBe(1)
  })

  it("login from the app's own origin works and sets a plain cookie over http", async () => {
    makeUser({
      email: 'a@example.com',
      passwordHash: await passwords.hashPassword('secure123'),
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

  it('Https host: login over an https Origin sets __Host-session_token with Secure', async () => {
    makeUser({
      email: 'a@example.com',
      passwordHash: await passwords.hashPassword('secure123'),
    })
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        origin: 'https://board.example.com',
        host: 'board.example.com',
      }),
    )
    await loginUser({
      data: { email: 'a@example.com', password: 'secure123', rememberMe: true },
    })
    expect(setCookies()).toEqual([
      expect.stringMatching(/^__Host-session_token=[0-9a-f]{64};.*; Secure$/),
    ])
  })

  it('Sixth attempt after five failures: CHALLENGE_REQUIRED and the password is not checked', async () => {
    const user = makeUser({
      email: 'six@example.com',
      passwordHash: await passwords.hashPassword('secure123'),
    })
    vi.mocked(getRequest).mockReturnValue(
      asRequest({ origin: 'http://app.example', host: 'app.example' }),
    )
    const attempt = (password: string) =>
      loginUser({
        data: { email: 'six@example.com', password, rememberMe: false },
      })
    const verify = vi.spyOn(passwords, 'verifyPassword')
    for (let i = 0; i < 5; i++) await attempt('wrong-password')
    expect(verify).toHaveBeenCalledTimes(5)
    verify.mockClear()

    const sixth = await attempt('secure123')

    expect(sixth).toMatchObject({ error: 'CHALLENGE_REQUIRED' })
    expect(verify).not.toHaveBeenCalled()
    expect(setCookies()).toEqual([])
    expect(countSessionsFor(user.id)).toBe(0)
    verify.mockRestore()
  }, 30_000)

  it('Registering: no session cookie is set and the check-email page is the redirect', async () => {
    vi.mocked(getRequest).mockReturnValue(
      asRequest({ origin: 'http://app.example', host: 'app.example' }),
    )

    const result = await registerUser({
      data: { username: 'newbie', email: 'new@example.com' },
    })

    expect(result).toEqual({
      success: true,
      redirect: '/register/check-email',
    })
    expect(setCookies()).toEqual([])
    expect(db.prepare('SELECT count(*) AS c FROM "Session"').get()).toEqual({
      c: 0,
    })
  })

  it('logout over https clears both cookie names and ends the session', async () => {
    const user = makeUser({ email: 'a@example.com' })
    const { token } = await createUserSession(user.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        origin: 'https://board.example.com',
        host: 'board.example.com',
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
  const https = {
    origin: 'https://board.example.com',
    host: 'board.example.com',
  }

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
      passwordHash: await passwords.hashPassword('secure123'),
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

describe('a configured https host reads only __Host-, on every request type', () => {
  // A page load, GET server function, attachment or /authorize carries no Origin
  // and, without TRUSTED_PROXY_IPS, no forwarded proto. The host alone decides.
  const noOrigin = { host: 'board.example.com' }

  it('a planted plain cookie with no Origin and no proxy header is not a login', async () => {
    const attacker = makeUser({ email: 'attacker@example.com' })
    const { token } = await createUserSession(attacker.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({ ...noOrigin, cookie: `session_token=${token}` }),
    )
    expect(await whoAmI({ data: undefined })).toEqual({
      error: 'UNAUTHORIZED',
      status: 401,
    })
    expect(countSessionsFor(attacker.id)).toBe(0)
  })

  it('the __Host- cookie is read with no Origin', async () => {
    const victim = makeUser({ email: 'victim@example.com' })
    const { token } = await createUserSession(victim.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({ ...noOrigin, cookie: `__Host-session_token=${token}` }),
    )
    expect(await whoAmI({ data: undefined })).toBe(victim.id)
  })

  it('the same cookie is a login on a LAN host the deployment does not list as https', async () => {
    const lan = makeUser({ email: 'lan@example.com' })
    const { token } = await createUserSession(lan.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        host: '192.168.1.20:3000',
        cookie: `session_token=${token}`,
      }),
    )
    expect(await whoAmI({ data: undefined })).toBe(lan.id)
  })
})

describe('two plain cookies on plain http are never cleared', () => {
  beforeEach(() => {
    vi.stubEnv('CLIENT_URL', 'http://app.parent.test')
  })

  it('stays unauthenticated, sends no Set-Cookie and ends no session, even from a sibling Origin', async () => {
    const victim = makeUser({ email: 'victim@example.com' })
    const attacker = makeUser({ email: 'attacker@example.com' })
    const own = await createUserSession(victim.id, false)
    const planted = await createUserSession(attacker.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        host: 'app.parent.test',
        origin: 'http://evil.parent.test',
        cookie: `session_token=${own.token}; session_token=${planted.token}`,
      }),
    )
    expect(await whoAmI({ data: undefined })).toEqual({
      error: 'UNAUTHORIZED',
      status: 401,
    })
    expect(setCookies()).toEqual([])
    expect(countSessionsFor(victim.id)).toBe(1)
    expect(countSessionsFor(attacker.id)).toBe(1)
  })
})

describe('only an allowed request settles cookies', () => {
  it('a foreign Origin on an https host neither clears nor ends a plain cookie', async () => {
    const user = makeUser({ email: 'u@example.com' })
    const { token } = await createUserSession(user.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        host: 'board.example.com',
        origin: 'https://evil.parent.test',
        cookie: `session_token=${token}`,
      }),
    )
    await whoAmI({ data: undefined })
    expect(setCookies()).toEqual([])
    expect(countSessionsFor(user.id)).toBe(1)
  })
})

describe('a session that cannot be ended keeps its cookie', () => {
  it('a read keeps going unauthenticated, does not clear, and the next request ends the session', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const attacker = makeUser({ email: 'attacker@example.com' })
    const { token } = await createUserSession(attacker.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        host: 'board.example.com',
        cookie: `session_token=${token}`,
      }),
    )
    const fail = vi
      .spyOn(sessionData, 'deleteAuthSessionStrict')
      .mockRejectedValueOnce(new Error('disk gone'))
    expect(await whoAmI({ data: undefined })).toEqual({
      error: 'UNAUTHORIZED',
      status: 401,
    })
    expect(logged).toHaveBeenCalled()
    expect(setCookies()).toEqual([])
    expect(countSessionsFor(attacker.id)).toBe(1)
    expect(await validateSessionToken(token)).not.toBeNull()
    fail.mockRestore()
    // The next request retries, ends it, and only then clears.
    expect(await whoAmI({ data: undefined })).toEqual({
      error: 'UNAUTHORIZED',
      status: 401,
    })
    expect(countSessionsFor(attacker.id)).toBe(0)
    expect(setCookies()).toHaveLength(1)
  })

  it('ends every token before clearing: one failing token leaves the clear out', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const user = makeUser({ email: 'u@example.com' })
    const a = await createUserSession(user.id, false)
    const b = await createUserSession(user.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        host: 'board.example.com',
        cookie: `session_token=${a.token}; session_token=${b.token}`,
      }),
    )
    const spy = vi
      .spyOn(sessionData, 'deleteAuthSessionStrict')
      .mockRejectedValueOnce(new Error('disk gone'))
    await whoAmI({ data: undefined })
    expect(setCookies()).toEqual([])
    expect(countSessionsFor(user.id)).toBe(1)
    spy.mockRestore()
  })

  it('login: a failed settle creates no session', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const user = makeUser({
      email: 'a@example.com',
      passwordHash: await passwords.hashPassword('secure123'),
    })
    const stale = await createUserSession(user.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        host: 'board.example.com',
        cookie: `session_token=${stale.token}`,
      }),
    )
    const spy = vi
      .spyOn(sessionData, 'deleteAuthSessionStrict')
      .mockRejectedValueOnce(new Error('disk gone'))
    await expect(
      loginUser({
        data: {
          email: 'a@example.com',
          password: 'secure123',
          rememberMe: false,
        },
      }),
    ).rejects.toThrow(SETTLE_FAILED)
    expect(countSessionsFor(user.id)).toBe(1)
    expect(setCookies()).toEqual([])
    spy.mockRestore()
  })
})
describe('sign-up completion: a failed settle writes nothing', () => {
  it('creates no user when a plain cookie cannot be ended', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const other = makeUser({ email: 'o@example.com' })
    const stale = await createUserSession(other.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        host: 'board.example.com',
        cookie: `session_token=${stale.token}`,
      }),
    )
    const spy = vi
      .spyOn(sessionData, 'deleteAuthSessionStrict')
      .mockRejectedValueOnce(new Error('disk gone'))
    const form = signupForm('new@example.com')
    await expect(completeSignup({ data: form })).rejects.toThrow(SETTLE_FAILED)
    expect(
      db
        .prepare('SELECT count(*) AS c FROM "User" WHERE email = ?')
        .get('new@example.com'),
    ).toEqual({ c: 0 })
    spy.mockRestore()
  })
})

describe('a read that cannot end a plain-cookie session', () => {
  it('still serves the user their __Host- session', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const victim = makeUser({ email: 'victim@example.com' })
    const own = await createUserSession(victim.id, false)
    const stale = await createUserSession(victim.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        host: 'board.example.com',
        cookie: `session_token=${stale.token}; __Host-session_token=${own.token}`,
      }),
    )
    const spy = vi
      .spyOn(sessionData, 'deleteAuthSessionStrict')
      .mockRejectedValueOnce(new Error('disk gone'))
    expect(await whoAmI({ data: undefined })).toBe(victim.id)
    expect(setCookies()).toEqual([])
    spy.mockRestore()
  })
})

describe('a plain cookie that names no live session', () => {
  it('is left alone: no Set-Cookie and no further work on later requests', async () => {
    const user = makeUser({ email: 'u@example.com' })
    const dead = await createUserSession(user.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        host: 'board.example.com',
        cookie: `session_token=${dead.token}`,
      }),
    )
    // First request: the session is live, so it is ended and the cookie cleared.
    await whoAmI({ data: undefined })
    expect(setCookies()).toHaveLength(1)
    responseHeaders = new Headers()
    // The sibling's cookie is still in the jar: the session is gone, nothing more to do.
    await whoAmI({ data: undefined })
    await whoAmI({ data: undefined })
    expect(setCookies()).toEqual([])
  })
})

describe('a host the deployment does not list (production)', () => {
  const alias = { host: 'alias.example.com' }

  it('authenticates neither cookie name, on a page read or a server function', async () => {
    const user = makeUser({ email: 'u@example.com' })
    const { token } = await createUserSession(user.id, false)
    for (const cookie of [
      `__Host-session_token=${token}`,
      `session_token=${token}`,
    ]) {
      vi.mocked(getRequest).mockReturnValue(asRequest({ ...alias, cookie }))
      expect(await whoAmI({ data: undefined })).toEqual({
        error: 'UNAUTHORIZED',
        status: 401,
      })
      expect(await currentUserState(getRequest())).toBeNull()
    }
    expect(setCookies()).toEqual([])
    expect(countSessionsFor(user.id)).toBe(1)
  })

  it('refuses login and register with a message naming the host and the variables, setting no cookie', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const user = makeUser({
      email: 'a@example.com',
      passwordHash: await passwords.hashPassword('secure123'),
    })
    vi.mocked(getRequest).mockReturnValue(
      asRequest({ ...alias, origin: 'https://alias.example.com' }),
    )
    expect(
      await loginUser({
        data: {
          email: 'a@example.com',
          password: 'secure123',
          rememberMe: false,
        },
      }),
    ).toMatchObject({
      error: 'ORIGIN_REFUSED',
      message: expect.stringContaining('alias.example.com'),
    })
    expect(setCookies()).toEqual([])
    expect(countSessionsFor(user.id)).toBe(0)
    await expect(
      registerUser({
        data: {
          username: 'mallory',
          email: 'm@example.com',
          password: 'secure123',
          confirmPassword: 'secure123',
        },
      }),
    ).resolves.toMatchObject({
      error: 'ORIGIN_REFUSED',
      message: expect.stringContaining('alias.example.com'),
    })
    expect(setCookies()).toEqual([])
  })

  it('refuses a request with no Origin as well, and a logout', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(getRequest).mockReturnValue(asRequest(alias))
    expect(await refused(() => logoutUser())).toBe(true)
    expect(setCookies()).toEqual([])
  })
})

describe('currentUserState reports a cookie conflict', () => {
  const lan = { host: '192.168.1.20:3000' }

  it('returns { conflict: true } for two plain cookies on a plain-http host', async () => {
    vi.mocked(getRequest).mockReturnValue(
      asRequest({
        ...lan,
        cookie: 'session_token=a; session_token=b',
      }),
    )
    expect(await currentUserState(getRequest())).toEqual({ conflict: true })
  })

  it('returns the user for one cookie and null for none', async () => {
    const user = makeUser({ email: 'u@example.com' })
    const { token } = await createUserSession(user.id, false)
    vi.mocked(getRequest).mockReturnValue(
      asRequest({ ...lan, cookie: `session_token=${token}` }),
    )
    expect(await currentUserState(getRequest())).toEqual({
      user: expect.objectContaining({ id: user.id }),
    })
    vi.mocked(getRequest).mockReturnValue(asRequest(lan))
    expect(await currentUserState(getRequest())).toBeNull()
  })
})

describe('sign-in and register while the browser sends two plain session cookies', () => {
  // A cookie planted with Path=/_serverFn reaches only server-function calls, so
  // the page loads signed out and every sign-in would "succeed" beside the plant.
  const lan = {
    host: '192.168.1.20:3000',
    origin: 'http://192.168.1.20:3000',
    cookie: 'session_token=mine; session_token=planted',
  }

  /** What the call returned, or the code it threw (see `refused`). */
  async function outcome(call: () => Promise<unknown>) {
    try {
      return await call()
    } catch (thrown) {
      return thrown
    }
  }

  it('login returns the conflict message, writes no Set-Cookie and creates no session', async () => {
    const user = makeUser({
      email: 'a@example.com',
      passwordHash: await passwords.hashPassword('secure123'),
    })
    vi.mocked(getRequest).mockReturnValue(asRequest(lan))
    const result = await outcome(() =>
      loginUser({
        data: {
          email: 'a@example.com',
          password: 'secure123',
          rememberMe: false,
        },
      }),
    )
    expect(result).toMatchObject({ error: 'SESSION_COOKIE_CONFLICT' })
    expect(setCookies()).toEqual([])
    expect(countSessionsFor(user.id)).toBe(0)
  })

  it('sign-up completion returns the conflict message and creates no user', async () => {
    const form = signupForm('c@example.com')
    vi.mocked(getRequest).mockReturnValue(asRequest(lan))
    expect(await completeSignup({ data: form })).toMatchObject({
      error: 'SESSION_COOKIE_CONFLICT',
    })
    expect(setCookies()).toEqual([])
    expect(
      db.prepare('SELECT 1 FROM "User" WHERE "email" = ?').get('c@example.com'),
    ).toBeUndefined()
  })

  it('one plain cookie still signs in', async () => {
    makeUser({
      email: 'a@example.com',
      passwordHash: await passwords.hashPassword('secure123'),
    })
    vi.mocked(getRequest).mockReturnValue(
      asRequest({ ...lan, cookie: 'session_token=only-one' }),
    )
    await loginUser({
      data: {
        email: 'a@example.com',
        password: 'secure123',
        rememberMe: false,
      },
    })
    expect(setCookies()).toHaveLength(1)
  })
})
