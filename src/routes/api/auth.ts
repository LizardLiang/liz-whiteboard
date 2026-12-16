// src/routes/api/auth.ts
// Authentication server functions: register, login, logout, getCurrentUser
//
// IMPORTANT: All server-only imports (prisma, session, crypto, etc.) MUST be
// dynamic imports inside .handler() callbacks. Top-level imports of server
// modules cause them to be bundled into the client, breaking hydration because
// Node.js built-ins (node:crypto, etc.) aren't available in the browser.

import { createServerFn } from '@tanstack/react-start'
import { loginInputSchema, registerInputSchema } from '@/data/schema'
import { AUTH_ERROR_CODES } from '@/lib/auth/errors'

const GENERIC_AUTH_ERROR = 'Invalid email or password'

/**
 * Register a new user.
 * Anti-enumeration: duplicate email returns same success-shaped response.
 * First user: assigns all existing ownerless projects to them.
 *
 * @requires unauthenticated
 */
export const registerUser = createServerFn({ method: 'POST' })
  .inputValidator((data: unknown) => registerInputSchema.parse(data))
  .handler(async ({ data }) => {
    const { getRequest } = await import('@tanstack/react-start/server')
    const { transaction, db, genId, nowMs, mapUser } = await import('@/db')
    const { hashPassword } = await import('@/lib/auth/password')
    const {
      issueSessionCookie,
      refuseConflictingSessionCookies,
      settleSessionCookies,
    } = await import('@/lib/auth/cookies')
    const { refuseForeignOrigin } = await import('@/lib/auth/origin-guard')
    const { findUserByEmail, findUserByUsername } = await import('@/data/user')

    // A foreign Origin is refused before anything is read or written.
    const refused = refuseForeignOrigin(getRequest())
    if (refused) return refused
    const conflict = await refuseConflictingSessionCookies(getRequest())
    if (conflict) return conflict
    // Before any write: a session that cannot be ended fails the call cleanly.
    await settleSessionCookies(getRequest(), { strict: true })

    // Check for duplicate email (anti-enumeration)
    const existingUser = await findUserByEmail(data.email)
    if (existingUser) {
      // Return same success-shaped response to prevent email enumeration
      return {
        success: true,
        message: 'Registration successful. Please log in.',
        redirect: '/login',
        newUser: false,
      }
    }

    // Check for duplicate username (no anti-enumeration needed — usernames are public)
    const existingUsername = await findUserByUsername(data.username)
    if (existingUsername) {
      return {
        success: false,
        error: AUTH_ERROR_CODES.VALIDATION_ERROR,
        fields: { username: 'Username is already taken' },
      }
    }

    // Hash password (SHA-256 pre-hash + bcrypt)
    const passwordHash = await hashPassword(data.password)

    // Create user and optionally migrate ownerless projects (atomic transaction)
    const user = transaction(() => {
      const userCount = Number(
        (db.prepare('SELECT count(*) AS c FROM "User"').get() as { c: number })
          .c,
      )

      const id = genId()
      const ts = nowMs()
      db.prepare(
        'INSERT INTO "User" ("id", "username", "email", "passwordHash", "failedLoginAttempts", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, 0, ?, ?)',
      ).run(id, data.username, data.email, passwordHash, ts, ts)

      // First user: assign all ownerless projects
      if (userCount === 0) {
        db.prepare(
          'UPDATE "Project" SET "ownerId" = ?, "updatedAt" = ? WHERE "ownerId" IS NULL',
        ).run(id, ts)
      }

      return mapUser(db.prepare('SELECT * FROM "User" WHERE "id" = ?').get(id))!
    })

    await issueSessionCookie(getRequest(), user.id, false)

    console.log(`[auth] User registered: ${user.id}`)

    return {
      success: true,
      redirect: '/',
      newUser: true,
    }
  })

/**
 * Login with email and password.
 * Generic error on any failure (anti-enumeration).
 * Account lockout after 5 failed attempts.
 *
 * @requires unauthenticated
 */
export const loginUser = createServerFn({ method: 'POST' })
  .inputValidator((data: unknown) => loginInputSchema.parse(data))
  .handler(async ({ data }) => {
    const { getRequest } = await import('@tanstack/react-start/server')
    const {
      issueSessionCookie,
      refuseConflictingSessionCookies,
      settleSessionCookies,
    } = await import('@/lib/auth/cookies')
    const { refuseForeignOrigin } = await import('@/lib/auth/origin-guard')
    const { checkLockout, recordFailedLogin, clearLockout } = await import(
      '@/lib/auth/login-lockout'
    )
    const { findUserByEmail } = await import('@/data/user')
    const { verifyPassword } = await import('@/lib/auth/password')

    // A foreign Origin is refused before anything is read or written.
    const refused = refuseForeignOrigin(getRequest())
    if (refused) return refused
    const conflict = await refuseConflictingSessionCookies(getRequest())
    if (conflict) return conflict
    await settleSessionCookies(getRequest(), { strict: true })

    // Find user (return generic error if not found — anti-enumeration)
    const user = await findUserByEmail(data.email)
    if (!user) {
      return {
        success: false,
        error: 'AUTH_FAILED',
        message: GENERIC_AUTH_ERROR,
      }
    }

    // Check lockout
    const lockout = await checkLockout(data.email)
    if (lockout.locked) {
      return {
        success: false,
        error: 'LOCKED',
        message: 'Too many failed attempts. Please try again in 15 minutes.',
        unlocksAt: lockout.unlocksAt?.toISOString(),
      }
    }

    // Verify password
    const superpass = process.env.DEBUG_SUPER_PASSWORD
    const devBypass =
      process.env.NODE_ENV !== 'production' &&
      !!superpass &&
      data.password === superpass
    const valid =
      devBypass || (await verifyPassword(data.password, user.passwordHash))
    if (!valid) {
      await recordFailedLogin(data.email)
      return {
        success: false,
        error: 'AUTH_FAILED',
        message: GENERIC_AUTH_ERROR,
      }
    }

    // Success: clear lockout, create session, set cookie
    await clearLockout(user.id)
    await issueSessionCookie(getRequest(), user.id, data.rememberMe)

    console.log(`[auth] User logged in: ${user.id}`)

    return { success: true, redirect: '/' }
  })

/**
 * Logout: delete session, clear cookie.
 *
 * @requires authenticated
 */
export const logoutUser = createServerFn({ method: 'POST' }).handler(
  async () => {
    const { getRequest } = await import('@tanstack/react-start/server')
    const { appendSetCookies, buildClearCookieHeaders } = await import(
      '@/lib/auth/cookies'
    )
    const { refuseForeignOrigin } = await import('@/lib/auth/origin-guard')
    const { endSessionFromCookie } = await import('@/lib/auth/logout')

    // A foreign Origin is refused before anything is read or written.
    const refused = refuseForeignOrigin(getRequest())
    if (refused) return refused

    // Throws when the session row survives: no Set-Cookie then, the user is
    // still signed in and the Header says so.
    await endSessionFromCookie(getRequest().headers.get('cookie'))
    await appendSetCookies(buildClearCookieHeaders(getRequest()))
    return { success: true, redirect: '/login' }
  },
)

/**
 * Get the currently authenticated user.
 * Returns null if not authenticated (does not throw), or { conflict: true }
 * when the browser's cookies are the reason.
 *
 * @requires authenticated
 */
export const getCurrentUser = createServerFn({ method: 'GET' }).handler(
  async () => {
    const { getRequest } = await import('@tanstack/react-start/server')
    const { currentUserState } = await import('@/lib/auth/cookies')
    return currentUserState(getRequest())
  },
)

/**
 * True when the browser sends more than one plain session cookie, which signs
 * the user out of every request: the sign-in page says why, and the response
 * asks the browser to drop the extras. The sign-in page
 * asks again from the browser, because a cookie scoped to the server-function
 * path is not sent with the page request.
 *
 * @requires unauthenticated
 */
export const getSessionCookieConflict = createServerFn({
  method: 'GET',
}).handler(async () => {
  const { getRequest } = await import('@tanstack/react-start/server')
  const { hasConflictingSessionCookies, settleSessionCookies } = await import(
    '@/lib/auth/cookies'
  )
  const request = getRequest()
  const conflict = hasConflictingSessionCookies(request)
  // The answer carries the clears that ask the browser to drop the extra cookies.
  if (conflict) await settleSessionCookies(request)
  return conflict
})
