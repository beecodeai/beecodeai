import { describe, expect, it, vi } from 'vitest'
import { MemoryModule } from '@/lib/sdk/modules/memory.js'

describe('MemoryModule', () => {
  it('queries by scope, unwraps the list envelope, deletes and restores by id', async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce({ items: [{ id: 1 }] })
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({
        entry: { id: 2 },
        children: [],
        deletedChildren: [],
        parent: null,
        source: {},
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ id: 2, kind: 'quote', status: 'unverified' })
    const memory = new MemoryModule({ post } as never)

    await expect(memory.list({ userId: 12, kind: 'quote', status: 'all' })).resolves.toEqual([
      { id: 1 },
    ])
    await memory.list({ teamId: 7 })
    await memory.get(2)
    await memory.delete(2)
    await expect(memory.restore(2)).resolves.toEqual({
      id: 2,
      kind: 'quote',
      status: 'unverified',
    })

    expect(post.mock.calls).toEqual([
      ['memory/list', { userId: 12, kind: 'quote', status: 'all' }],
      ['memory/list', { teamId: 7 }],
      ['memory/get', { id: 2 }],
      ['memory/delete', { id: 2 }],
      ['memory/restore', { id: 2 }],
    ])
  })
})
