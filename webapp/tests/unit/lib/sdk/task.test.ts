import { describe, expect, it, vi } from 'vitest'
import { TaskModule } from '../../../../src/lib/sdk/modules/task.js'

function http(post: ReturnType<typeof vi.fn>) {
  return { post, resolveFileAccessPaths: (paths: unknown) => paths } as never
}

describe('TaskModule.update', () => {
  it('sends only task update fields accepted by the central route', async () => {
    const post = vi.fn().mockResolvedValue({})
    const task = new TaskModule(http(post))

    await task.update({ id: 'task-1', title: 'updated' })

    expect(post).toHaveBeenCalledWith('task/update', { id: 'task-1', title: 'updated' })
  })
})

describe('TaskModule.updateAgents', () => {
  it('sends an independent role assignment through the shared SDK contract', async () => {
    const post = vi.fn().mockResolvedValue({})
    const task = new TaskModule(http(post))

    await task.updateAgents({
      id: 'repo_1',
      changes: [{ action: 'assign_role', role: 'executor', toAgentId: 'agent-a' }],
      authorId: 'boss',
      authorType: 'human',
    })

    expect(post).toHaveBeenCalledWith('task/updateAgents', {
      id: 'repo_1',
      changes: [{ action: 'assign_role', role: 'executor', toAgentId: 'agent-a' }],
      authorId: 'boss',
      authorType: 'human',
    })
  })
})

describe('TaskModule.updateAutoFollowUp', () => {
  it('uses the dedicated auto follow-up method', async () => {
    const post = vi.fn().mockResolvedValue({})
    const task = new TaskModule(http(post))

    await task.updateAutoFollowUp({
      id: 'repo_1',
      enabled: true,
      authorId: 'boss',
      authorType: 'human',
    })

    expect(post).toHaveBeenCalledWith('task/setAutoFollowUp', {
      id: 'repo_1',
      enabled: true,
      authorId: 'boss',
      authorType: 'human',
    })
  })
})

describe('TaskModule central event cursor', () => {
  it('reads Task Events with canonical afterEventId', async () => {
    const post = vi.fn().mockResolvedValue({ items: [] })
    const task = new TaskModule(http(post))
    await task.getEvents({ taskId: 'task-1', afterEventId: 41 })
    expect(post).toHaveBeenCalledWith('task/getEvents', {
      taskId: 'task-1',
      afterEventId: 41,
    })
  })

  it('uses bounded event pages with a frozen waterline', async () => {
    const post = vi.fn().mockResolvedValue({ items: [], nextAfterEventId: 41, hasMore: false })
    const task = new TaskModule(http(post))
    await task.getEventsPage({ taskId: 1, afterEventId: 41, throughEventId: 90 })
    expect(post).toHaveBeenCalledWith('task/getEvents', {
      taskId: 1,
      afterEventId: 41,
      throughEventId: 90,
      limit: 50,
    })
  })

  it('preserves Human display names and resolves event file access paths', async () => {
    const ref = 'mention://workfile/2/901.md'
    const post = vi.fn().mockResolvedValue({
      items: [
        {
          id: 9,
          taskId: 1,
          type: 'comment',
          authorId: 7,
          authorType: 'human',
          authorDisplayName: '王芳',
          content: `[报告](${ref})`,
          createdAt: 10,
          fileAccessPaths: { [ref]: '/api/workfile/2/901.md?accessToken=value' },
        },
      ],
    })
    const resolveFileAccessPaths = vi.fn(() => ({
      [ref]: 'https://server.test/api/workfile/2/901.md?accessToken=value',
    }))
    const task = new TaskModule({ post, resolveFileAccessPaths } as never)

    const [event] = await task.getEvents({ taskId: 1 })

    expect(event.authorDisplayName).toBe('王芳')
    expect(event.fileAccessPaths?.[ref]).toContain('https://server.test/api/workfile/')
  })
})

describe('TaskModule Human file access paths', () => {
  it('resolves Task description mappings through the configured Server base URL', async () => {
    const ref = 'mention://attachment/20260814/0198a123-4567-7890-abcd-ef0123456789.txt'
    const post = vi.fn().mockResolvedValue({
      id: 1,
      description: `[附件](${ref})`,
      fileAccessPaths: { [ref]: '/api/attachment/access' },
    })
    const resolveFileAccessPaths = vi.fn(() => ({
      [ref]: 'https://server.test/api/attachment/access',
    }))
    const task = new TaskModule({ post, resolveFileAccessPaths } as never)

    const result = await task.get({ id: 1 })

    expect(result.fileAccessPaths?.[ref]).toBe('https://server.test/api/attachment/access')
    expect(resolveFileAccessPaths).toHaveBeenCalledWith({ [ref]: '/api/attachment/access' })
  })
})

describe('TaskModule bounded lists', () => {
  it('defaults new list pages to 50 without changing legacy list', async () => {
    const post = vi
      .fn()
      .mockResolvedValue({ items: [], nextCursor: null, hasMore: false, total: 0 })
    const task = new TaskModule(http(post))
    await task.listPage({ status: 'open' })
    expect(post).toHaveBeenCalledWith('task/list', { status: 'open', limit: 50 })
  })
})

describe('TaskModule lifecycle', () => {
  it('sends only lifecycle fields accepted by the central routes', async () => {
    const post = vi.fn().mockResolvedValue({})
    const task = new TaskModule(http(post))

    await task.close({ id: 'task-1', permanent: true })
    await task.reopen({ id: 'task-1' })

    expect(post).toHaveBeenNthCalledWith(1, 'task/close', { id: 'task-1', permanent: true })
    expect(post).toHaveBeenNthCalledWith(2, 'task/reopen', { id: 'task-1' })
  })
})
