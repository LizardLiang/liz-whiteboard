// src/routes/api/reset-race.test.ts
// The real resetPassword server function: one reset link sets one password,
// also when two submissions run together. Only the request context is mocked.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getRequest } from '@tanstack/react-start/server'
import { resetPassword } from './auth'
import { createResetToken } from '@/data/password-reset'
import { generateOpaqueToken, hashOpaqueToken } from '@/lib/auth/opaque-token'
import * as passwords from '@/lib/auth/password'
import { db, nowMs } from '@/db'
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

async function link() {
  const user = makeUser({ passwordHash: 'old-hash' })
  const token = generateOpaqueToken()
  await createResetToken(user.id, hashOpaqueToken(token))
  return { user, token }
}

const submit = (token: string, password: string) =>
  resetPassword({
    data: { token, password, confirmPassword: password },
  }) as Promise<{ success: boolean; error?: string }>

const storedHash = (userId: string) =>
  (
    db.prepare('SELECT passwordHash FROM "User" WHERE id = ?').get(userId) as {
      passwordHash: string
    }
  ).passwordHash

describe('a reset link is claimed with the password it sets', () => {
  it('two submissions that overlap: one succeeds and its password is stored', async () => {
    const { user, token } = await link()
    const real = passwords.hashPassword
    let second: Awaited<ReturnType<typeof submit>> | undefined
    // The second submission runs whole while the first is hashing, so both
    // have seen a usable link.
    const spy = vi
      .spyOn(passwords, 'hashPassword')
      .mockImplementationOnce(async (password) => {
        second = await submit(token, 'second-password-2')
        return real(password)
      })

    const first = await submit(token, 'first-password-1')
    spy.mockRestore()

    expect(second?.success).toBe(true)
    expect(first).toMatchObject({ success: false, error: 'INVALID_TOKEN' })
    expect(
      await passwords.verifyPassword('second-password-2', storedHash(user.id)),
    ).toBe(true)
  })
  it('a link that expires while the password is being hashed sets nothing', async () => {
    const { user, token } = await link()
    const real = passwords.hashPassword
    const spy = vi
      .spyOn(passwords, 'hashPassword')
      .mockImplementationOnce(async (password) => {
        db.prepare('UPDATE "PasswordResetToken" SET "expiresAt" = ?').run(
          nowMs() - 1,
        )
        return real(password)
      })

    const result = await submit(token, 'first-password-1')
    spy.mockRestore()

    expect(result).toMatchObject({ success: false, error: 'INVALID_TOKEN' })
    expect(storedHash(user.id)).toBe('old-hash')
  })
})
