import { describe, expect, it, vi } from 'vitest'
import { MemoryModule } from '@/lib/sdk/modules/memory.js'

describe('MemoryModule', () => {
  it('projects one owner pool and uses the human actor for mutations', async () => {
    const post = vi.fn().mockResolvedValue({ affectedMemoryIds: [] })
    const memory = new MemoryModule({ post } as never)

    await memory.list({ scope: 'agent', memoryPoolId: 12 })
    await memory.list({ scope: 'repo', repoId: 7 })
    await memory.add({
      scope: 'agent',
      memoryPoolId: 12,
      name: '解释应保持简洁直接',
      contents: ['Prefer concise explanations'],
    })
    await memory.add({
      scope: 'repo',
      repoId: 7,
      name: '构建应使用规范入口',
      contents: ['Use the canonical build'],
    })
    await memory.edit({
      id: 12,
      ifVersion: 3,
      name: '解释应直接给出结论',
      content: 'Prefer direct explanations',
    })
    await memory.forget({ ids: [12] })
    await memory.restore({ ids: [12] })
    await memory.purge({ ids: [12] })

    expect(post.mock.calls).toEqual([
      [
        'memory/list',
        { memoryPoolId: 12, authorType: 'human', scopes: ['agent'], includeForgotten: true },
      ],
      ['memory/list', { repoId: 7, authorType: 'human', scopes: ['repo'], includeForgotten: true }],
      [
        'memory/add',
        {
          scope: 'agent',
          memoryPoolId: 12,
          authorType: 'human',
          name: '解释应保持简洁直接',
          contents: ['Prefer concise explanations'],
        },
      ],
      [
        'memory/add',
        {
          scope: 'repo',
          repoId: 7,
          authorType: 'human',
          name: '构建应使用规范入口',
          contents: ['Use the canonical build'],
        },
      ],
      [
        'memory/edit',
        {
          id: 12,
          ifVersion: 3,
          name: '解释应直接给出结论',
          content: 'Prefer direct explanations',
          authorType: 'human',
        },
      ],
      ['memory/forget', { ids: [12], authorType: 'human' }],
      ['memory/restore', { ids: [12], authorType: 'human' }],
      ['memory/purge', { ids: [12], authorType: 'human' }],
    ])
  })
})
