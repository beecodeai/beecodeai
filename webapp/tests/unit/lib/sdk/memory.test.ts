import { describe, expect, it, vi } from 'vitest'
import { MemoryModule } from '@/lib/sdk/modules/memory.js'

describe('MemoryModule', () => {
  it('queries by scope, unwraps the list envelope, and deletes by id', async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce({ items: [{ id: 1 }] })
      .mockResolvedValueOnce({ entry: { id: 2 }, children: [], parent: null, source: {} })
      .mockResolvedValueOnce({})
    const memory = new MemoryModule({ post } as never)

    await expect(memory.list({ userId: 12, kind: 'quote', status: 'all' })).resolves.toEqual([
      { id: 1 },
    ])
    await memory.list({ repoId: 7 })
    await memory.get(2)
    await memory.delete(2)

    expect(post.mock.calls).toEqual([
      ['memory/list', { userId: 12, kind: 'quote', status: 'all' }],
      ['memory/list', { repoId: 7 }],
      ['memory/get', { id: 2 }],
      ['memory/delete', { id: 2 }],
    ])
  })
})
