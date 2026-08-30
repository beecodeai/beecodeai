import { describe, expect, it, vi } from 'vitest'
import { MemoryPoolModule } from '@/lib/sdk/modules/memory-pool.js'

describe('MemoryPoolModule', () => {
  it('uses the Human actor for every lifecycle operation', async () => {
    const post = vi.fn().mockResolvedValue({ items: [] })
    const memoryPool = new MemoryPoolModule({ post } as never)

    await memoryPool.list()
    await memoryPool.get(3)
    await memoryPool.create('Shared experience')
    await memoryPool.rename(3, 'Shared Memory')
    await memoryPool.bind(7, 3)
    await memoryPool.merge(3, [5])

    expect(post.mock.calls).toEqual([
      ['memoryPool/list', { authorType: 'human' }],
      ['memoryPool/get', { authorType: 'human', id: 3 }],
      ['memoryPool/create', { authorType: 'human', name: 'Shared experience' }],
      ['memoryPool/rename', { authorType: 'human', id: 3, name: 'Shared Memory' }],
      ['memoryPool/bind', { authorType: 'human', agentId: 7, memoryPoolId: 3 }],
      ['memoryPool/merge', { authorType: 'human', targetPoolId: 3, sourcePoolIds: [5] }],
    ])
  })
})
