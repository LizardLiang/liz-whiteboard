// @vitest-environment node
// src/routes/api/login-reset-race.test.ts
// The real loginUser server function: a password reset that lands while the old
// password is being compared leaves that sign-in with no session.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getRequest } from '@tanstack/react-start/server'
import { loginUser } from './auth'
import { completePasswordReset, createResetToken } from '@/data/password-reset'
import { generateOpaqueToken, hashOpaqueToken } from '@/lib/auth/opaque-token'
import * as passwords from '@/lib/auth/password'
import { db } from '@/db'
import { makeUser, resetDb } from '@/test/db-helpers'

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

beforeEach(() => {
  resetDb()
  vi.mocked(getRequest).mockReturnValue(
    new Request('http://localhost/_serverFn/x', { method: 'POST' }),
  )
})

const PASSWORD = 'Old-password-1'

const sessions = () =>
  (db.prepare('SELECT COUNT(*) AS n FROM "Session"').get() as { n: number }).n

async function account() {
  const email = 'racer@example.com'
  const passwordHash = await passwords.hashPassword(PASSWORD)
  return { ...makeUser({ email, passwordHash }), email }
}

const signIn = (email: string) =>
  loginUser({
    data: { email, password: PASSWORD, rememberMe: false },
  }) as Promise<{ success: boolean; error?: string }>

describe('a sign-in and a password reset at the same time', () => {
  it('signs in when nothing changes', async () => {
    const user = await account()

    await expect(signIn(user.email)).resolves.toMatchObject({ success: true })
    expect(sessions()).toBe(1)
  })

  it('a reset during the comparison: the old password gets no session', async () => {
    const user = await account()
    const token = generateOpaqueToken()
    await createResetToken(user.id, hashOpaqueToken(token))
    const real = passwords.verifyPassword
    const spy = vi
      .spyOn(passwords, 'verifyPassword')
      .mockImplementationOnce(async (password, hash) => {
        const valid = await real(password, hash)
        completePasswordReset(hashOpaqueToken(token), 'new-hash')
        return valid
      })

    const result = await signIn(user.email)
    spy.mockRestore()

    expect(result).toMatchObject({ success: false, error: 'AUTH_FAILED' })
    expect(sessions()).toBe(0)
  })
})
