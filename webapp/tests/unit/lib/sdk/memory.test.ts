import { describe, expect, it, vi } from 'vitest'
import { MemoryModule } from '@/lib/sdk/modules/memory.js'

describe('MemoryModule', () => {
  it('uses the human actor and includes forgotten records for Webapp operations', async () => {
    const post = vi.fn().mockResolvedValue({
      effective_context: { capacity_chars: 8000, used_chars: 0 },
      memories: [],
    })
    const memory = new MemoryModule({ post } as never)

    await memory.list({ agent_id: 'example' })
    await memory.add({ agent_id: 'example', contents: ['Prefer concise explanations'] })
    await memory.edit({ agent_id: 'example', id: 12, content: 'Prefer direct explanations' })
    await memory.forget({ agent_id: 'example', ids: [12] })
    await memory.restore({ agent_id: 'example', ids: [12] })
    await memory.purge({ agent_id: 'example', ids: [12] })

    expect(post.mock.calls).toEqual([
      ['memory/list', { agent_id: 'example', include_forgotten: true }],
      [
        'memory/add',
        {
          agent_id: 'example',
          include_forgotten: true,
          author_type: 'human',
          contents: ['Prefer concise explanations'],
        },
      ],
      [
        'memory/edit',
        {
          agent_id: 'example',
          include_forgotten: true,
          author_type: 'human',
          id: 12,
          content: 'Prefer direct explanations',
        },
      ],
      [
        'memory/forget',
        {
          agent_id: 'example',
          include_forgotten: true,
          author_type: 'human',
          ids: [12],
        },
      ],
      [
        'memory/restore',
        {
          agent_id: 'example',
          include_forgotten: true,
          author_type: 'human',
          ids: [12],
        },
      ],
      [
        'memory/purge',
        {
          agent_id: 'example',
          include_forgotten: true,
          author_type: 'human',
          ids: [12],
        },
      ],
    ])
  })
})
