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
    const { setResponseHeader } = await import('@tanstack/react-start/server')
    const { transaction, db, genId, nowMs, mapUser } = await import('@/db')
    const { hashPassword } = await import('@/lib/auth/password')
    const { createUserSession } = await import('@/lib/auth/session')
    const { buildSetCookieHeader } = await import('@/lib/auth/cookies')
    const { findUserByEmail, findUserByUsername } = await import('@/data/user')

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

    // Create session and set cookie
    const { token } = await createUserSession(user.id, false)

    setResponseHeader('Set-Cookie', buildSetCookieHeader(token, false))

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
    const { setResponseHeader } = await import('@tanstack/react-start/server')
    const { createUserSession } = await import('@/lib/auth/session')
    const { buildSetCookieHeader } = await import('@/lib/auth/cookies')
    const { checkLockout, recordFailedLogin, clearLockout } = await import(
      '@/lib/auth/rate-limit'
    )
    const { findUserByEmail } = await import('@/data/user')
    const { verifyPassword } = await import('@/lib/auth/password')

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
    const { token } = await createUserSession(user.id, data.rememberMe)

    setResponseHeader(
      'Set-Cookie',
      buildSetCookieHeader(token, data.rememberMe),
    )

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
    const { getRequest, setResponseHeader } = await import(
      '@tanstack/react-start/server'
    )
    const { db } = await import('@/db')
    const { parseSessionCookie, buildClearCookieHeader } = await import(
      '@/lib/auth/cookies'
    )
    const { deleteAuthSession } = await import('@/data/session')
    const { hashToken } = await import('@/lib/auth/session')
    const { disconnectSession } = await import('@/lib/auth/socket-guard')

    const request = getRequest()
    const cookieHeader = request.headers.get('cookie')
    const token = parseSessionCookie(cookieHeader)

    if (token) {
      const tokenHash = hashToken(token)
      // Find and delete the session
      const session = db
        .prepare('SELECT "id", "userId" FROM "Session" WHERE "tokenHash" = ?')
        .get(tokenHash) as { id: string; userId: string } | undefined
      if (session) {
        await deleteAuthSession(session.id)
        disconnectSession(session.id)
        console.log(`[auth] User logged out: ${session.userId}`)
      }
    }

    setResponseHeader('Set-Cookie', buildClearCookieHeader())
    return { success: true, redirect: '/login' }
  },
)

/**
 * Get the currently authenticated user.
 * Returns null if not authenticated (does not throw).
 *
 * @requires authenticated
 */
export const getCurrentUser = createServerFn({ method: 'GET' }).handler(
  async () => {
    const { getRequest } = await import('@tanstack/react-start/server')
    const { parseSessionCookie } = await import('@/lib/auth/cookies')
    const { validateSessionToken } = await import('@/lib/auth/session')

    const request = getRequest()
    const cookieHeader = request.headers.get('cookie')
    const token = parseSessionCookie(cookieHeader)

    if (!token) return null

    const authResult = await validateSessionToken(token)
    if (!authResult) return null

    return { user: authResult.user }
  },
)
