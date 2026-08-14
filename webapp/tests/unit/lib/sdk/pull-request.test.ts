import { describe, expect, it, vi } from 'vitest'
import { PullRequestModule } from '@/lib/sdk/modules/pull-request.js'

describe('PullRequestModule.merge', () => {
  it('sends only the task, explicit URL, and human author constraint', async () => {
    const post = vi.fn().mockResolvedValue({})
    const pullRequest = new PullRequestModule({ post } as never)

    await pullRequest.merge({
      taskId: 'repo_1',
      sessionId: 'session-1',
      url: 'https://github.com/acme/app/pull/12',
      authorType: 'human',
    })

    expect(post).toHaveBeenCalledWith('pullRequest/merge', {
      taskId: 'repo_1',
      sessionId: 'session-1',
      url: 'https://github.com/acme/app/pull/12',
      authorType: 'human',
    })
  })
})
