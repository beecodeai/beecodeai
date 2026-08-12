import { describe, expect, it, vi } from 'vitest'
import { PullRequestModule } from '@/lib/sdk/modules/pull-request.js'

describe('PullRequestModule.merge', () => {
  it('sends only the task, explicit URL, and human author constraint', async () => {
    const post = vi.fn().mockResolvedValue({})
    const pullRequest = new PullRequestModule({ post } as never)

    await pullRequest.merge({
      task_id: 'repo_1',
      session_id: 'session-1',
      url: 'https://github.com/acme/app/pull/12',
      author_type: 'human',
    })

    expect(post).toHaveBeenCalledWith('pull-request/merge', {
      task_id: 'repo_1',
      session_id: 'session-1',
      url: 'https://github.com/acme/app/pull/12',
      author_type: 'human',
    })
  })
})
