import { describe, expect, it, vi } from 'vitest'
import { ModelProviderModule } from '@/lib/sdk/modules/provider.js'
import { PullRequestModule } from '@/lib/sdk/modules/pull-request.js'
import { SessionModule } from '@/lib/sdk/modules/session.js'
import { UsageModule } from '@/lib/sdk/modules/usage.js'

describe('multi-Computer transient routing contracts', () => {
  it('routes Session facts while Server owns Session-to-Computer resolution', async () => {
    const post = vi.fn().mockImplementation(async (method: string) =>
      method === 'session/runtimeInfo'
        ? {
            runtime: 'codex',
            context: { status: 'unavailable', reason: 'no_data', message: 'none' },
            model: { status: 'unavailable', reason: 'no_data', message: 'none' },
            reasoningEffort: { status: 'unavailable', reason: 'no_data', message: 'none' },
            additiveFieldFromNewServer: true,
          }
        : {},
    )
    const session = new SessionModule({ post } as never)
    await session.gitStatus({ sessionId: 1, computerId: 2 })
    await session.getContextUsage({ sessionId: 1 })
    await session.runtimeInfo({ sessionId: 1 })
    expect(post.mock.calls).toEqual([
      ['session/gitStatus', { sessionId: 1, computerId: 2 }],
      ['session/contextUsage', { sessionId: 1 }],
      ['session/runtimeInfo', { sessionId: 1 }],
    ])
  })

  it('routes transient Provider self-test and usage requests', async () => {
    const post = vi.fn().mockResolvedValue({ results: [] })
    const provider = new ModelProviderModule({ post } as never)
    const usage = new UsageModule({ post } as never)
    const selfTest = {
      apiKey: 'key',
      anthropicUrl: null,
      openaiUrl: 'https://api.example.test/v1',
      isSupportResponsesApi: false,
      modelId: 'm',
    }
    await provider.selfTest(selfTest)
    await usage.generate({ computerId: 'c-1', days: 14 })
    expect(post.mock.calls).toEqual([
      ['modelProvider/selfTest', selfTest, 30_000],
      ['usage/generate', { computerId: 'c-1', days: 14 }, 70_000],
    ])
  })

  it('routes PR operations through the Task executor', async () => {
    const post = vi.fn().mockResolvedValue({})
    const pr = new PullRequestModule({ post } as never)
    await pr.view({ taskId: 't-1', url: 'https://example.test/pr/1' })
    await pr.merge({
      taskId: 't-1',
      url: 'https://example.test/pr/1',
    })
    expect(post.mock.calls).toEqual([
      ['pullRequest/view', { taskId: 't-1', url: 'https://example.test/pr/1' }],
      [
        'pullRequest/merge',
        {
          taskId: 't-1',
          url: 'https://example.test/pr/1',
        },
      ],
    ])
  })
})
