import { describe, expect, it, vi } from 'vitest'
import { UserModule } from '@/lib/sdk/modules/user.js'

const user = (id: number) => ({
  id,
  email: `user${id}@example.com`,
  displayName: `User ${id}`,
  status: 'active' as const,
  isSuperAdmin: false,
  createdAt: id,
  updatedAt: id,
})

describe('UserModule', () => {
  it('reads every user/list page before returning the countable list', async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce({ items: [user(1)], nextCursor: 'next-page' })
      .mockResolvedValueOnce({ items: [user(2)], nextCursor: null })
    const module = new UserModule({ post } as never)

    await expect(module.list()).resolves.toEqual([user(1), user(2)])
    expect(post.mock.calls).toEqual([
      ['user/list', { status: undefined, limit: 100, cursor: undefined }],
      ['user/list', { status: undefined, limit: 100, cursor: 'next-page' }],
    ])
  })
})
