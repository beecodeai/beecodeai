import { describe, expect, it, vi } from 'vitest'
import { PullRequestModule } from '@/lib/sdk/modules/pull-request.js'

describe('PullRequestModule.merge', () => {
  it('sends the task, URL, and optional Human Computer selection', async () => {
    const post = vi.fn().mockResolvedValue({})
    const pullRequest = new PullRequestModule({ post } as never)

    await pullRequest.merge({
      taskId: 1,
      url: 'https://github.com/acme/app/pull/12',
      computerId: 22,
    })

    expect(post).toHaveBeenCalledWith('pullRequest/merge', {
      taskId: 1,
      url: 'https://github.com/acme/app/pull/12',
      computerId: 22,
    })
  })

  it('lists only the Server-filtered Computer choices for a Task', async () => {
    const post = vi.fn().mockResolvedValue({ items: [], recentComputerId: null })
    const pullRequest = new PullRequestModule({ post } as never)

    await pullRequest.listComputers({ taskId: 1 })

    expect(post).toHaveBeenCalledWith('pullRequest/listComputers', { taskId: 1 })
  })
})
