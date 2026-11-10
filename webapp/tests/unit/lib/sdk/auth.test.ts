import { describe, expect, it, vi } from 'vitest'
import { AuthModule } from '@/lib/sdk/modules/auth.js'

const legacyUser = {
  id: 1,
  account: 'legacy@example.test',
  displayName: 'Legacy',
  status: 'active' as const,
  createdAt: 1,
  updatedAt: 1,
}

describe('AuthModule compatibility', () => {
  it('treats a missing isSuperAdmin as member so a new App can reach an older Server', async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce({
        token: 'legacy-token',
        user: legacyUser,
        authSession: { id: 1, createdAt: 1 },
      })
      .mockResolvedValueOnce({ user: legacyUser, authSession: { id: 1, createdAt: 1 } })
    const module = new AuthModule({ post } as never)

    const login = await module.login({ account: 'legacy@example.test', password: 'password' })
    expect(login.user.isSuperAdmin).toBe(false)

    const me = await module.me()
    expect(me.user.isSuperAdmin).toBe(false)
  })
})
