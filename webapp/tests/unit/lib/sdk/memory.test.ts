import { describe, expect, it, vi } from 'vitest'
import { MemoryModule } from '@/lib/sdk/modules/memory.js'

describe('MemoryModule', () => {
  it('uses the human actor and includes forgotten records for Webapp operations', async () => {
    const post = vi.fn().mockResolvedValue({
      effective_context: { capacity_chars: 8000, used_chars: 0 },
      memories: [],
    })
    const memory = new MemoryModule({ post } as never)

    await memory.list({ agentId: 'example' })
    await memory.add({ agentId: 'example', contents: ['Prefer concise explanations'] })
    await memory.edit({ agentId: 'example', id: 12, content: 'Prefer direct explanations' })
    await memory.forget({ agentId: 'example', ids: [12] })
    await memory.restore({ agentId: 'example', ids: [12] })
    await memory.purge({ agentId: 'example', ids: [12] })

    expect(post.mock.calls).toEqual([
      ['memory/list', { agentId: 'example', includeForgotten: true }],
      [
        'memory/add',
        {
          agentId: 'example',
          includeForgotten: true,
          authorType: 'human',
          contents: ['Prefer concise explanations'],
        },
      ],
      [
        'memory/edit',
        {
          agentId: 'example',
          includeForgotten: true,
          authorType: 'human',
          id: 12,
          content: 'Prefer direct explanations',
        },
      ],
      [
        'memory/forget',
        {
          agentId: 'example',
          includeForgotten: true,
          authorType: 'human',
          ids: [12],
        },
      ],
      [
        'memory/restore',
        {
          agentId: 'example',
          includeForgotten: true,
          authorType: 'human',
          ids: [12],
        },
      ],
      [
        'memory/purge',
        {
          agentId: 'example',
          includeForgotten: true,
          authorType: 'human',
          ids: [12],
        },
      ],
    ])
  })
})
