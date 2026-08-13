import { describe, expect, it, vi } from 'vitest'
import { ModelProviderModule } from '@/lib/sdk/modules/provider.js'
import { PullRequestModule } from '@/lib/sdk/modules/pull-request.js'
import { SessionModule } from '@/lib/sdk/modules/session.js'
import { UsageModule } from '@/lib/sdk/modules/usage.js'

describe('multi-Computer transient routing contracts', () => {
  it('routes Session facts with matching Session and Computer identities', async () => {
    const post = vi.fn().mockResolvedValue({})
    const session = new SessionModule({ post } as never)
    await session.gitStatus({ session_id: 's-1', computer_id: 'c-1' })
    await session.getContextUsage({ session_id: 's-1', computer_id: 'c-1' })
    expect(post.mock.calls).toEqual([
      ['session/gitStatus', { session_id: 's-1', computer_id: 'c-1' }],
      ['session/getContextUsage', { session_id: 's-1', computer_id: 'c-1' }],
    ])
  })

  it('routes Provider self-test and usage to an explicit Computer', async () => {
    const post = vi.fn().mockResolvedValue({ results: [] })
    const provider = new ModelProviderModule({ post } as never)
    const usage = new UsageModule({ post } as never)
    await provider.selfTest({ computer_id: 'c-1', env: { OPENAI_MODEL: 'm' } })
    await usage.generate({ computer_id: 'c-1', days: 14 })
    expect(post.mock.calls).toEqual([
      ['model-provider/selfTest', { computer_id: 'c-1', env: { OPENAI_MODEL: 'm' } }, 30_000],
      ['usage/generate', { computer_id: 'c-1', days: 14 }, 70_000],
    ])
  })

  it('routes PR operations through the executor Session', async () => {
    const post = vi.fn().mockResolvedValue({})
    const pr = new PullRequestModule({ post } as never)
    await pr.view({ task_id: 't-1', session_id: 's-1', url: 'https://example.test/pr/1' })
    await pr.merge({
      task_id: 't-1',
      session_id: 's-1',
      url: 'https://example.test/pr/1',
      author_type: 'human',
    })
    expect(post.mock.calls).toEqual([
      [
        'pull-request/view',
        { task_id: 't-1', session_id: 's-1', url: 'https://example.test/pr/1' },
      ],
      [
        'pull-request/merge',
        {
          task_id: 't-1',
          session_id: 's-1',
          url: 'https://example.test/pr/1',
          author_type: 'human',
        },
      ],
    ])
  })
})
