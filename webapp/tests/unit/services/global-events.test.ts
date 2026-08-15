import { beforeEach, describe, expect, it, vi } from 'vitest'

const sessionStore = { fetchSessions: vi.fn() }
const taskStore = { loadTask: vi.fn() }

vi.mock('@/services/session-store.js', () => ({
  useSessionStore: { getState: () => sessionStore },
}))
vi.mock('@/services/task-store.js', () => ({
  useTaskStore: { getState: () => taskStore },
}))

beforeEach(() => {
  vi.clearAllMocks()
  taskStore.loadTask.mockResolvedValue(undefined)
  sessionStore.fetchSessions.mockResolvedValue(undefined)
})

describe('global-event refresh hints', () => {
  it.each(['task.created', 'task.updated'] as const)(
    '%s refreshes the authoritative Task snapshot instead of applying its payload',
    async (type) => {
      const { handleGlobalEvent } = await import('@/services/global-events.js')
      handleGlobalEvent({ type, task: { id: 'task-1', title: 'stale payload' } } as never)
      expect(taskStore.loadTask).toHaveBeenCalledWith('task-1')
    },
  )

  it.each(['session.created', 'session.updated'] as const)(
    '%s refreshes the authoritative Session list instead of applying its payload',
    async (type) => {
      const { handleGlobalEvent } = await import('@/services/global-events.js')
      handleGlobalEvent({ type, session: { id: 'session-1', taskId: 'task-1' } } as never)
      expect(sessionStore.fetchSessions).toHaveBeenCalledWith('task-1')
    },
  )

  it('coalesces duplicate and reordered hints and never forwards their untrusted bodies', async () => {
    let resolveRefresh: () => void = () => undefined
    taskStore.loadTask.mockReturnValue(new Promise<void>((resolve) => (resolveRefresh = resolve)))
    const { handleGlobalEvent } = await import('@/services/global-events.js')

    handleGlobalEvent({
      type: 'task.updated',
      task: { id: 'task-1', title: 'malicious newer notification body', lastEventId: 99 },
    } as never)
    handleGlobalEvent({
      type: 'task.created',
      task: { id: 'task-1', title: 'stale reordered notification body', lastEventId: 1 },
    } as never)
    handleGlobalEvent({
      type: 'task.updated',
      task: { id: 'task-1', title: 'duplicate notification body', lastEventId: 99 },
    } as never)

    expect(taskStore.loadTask).toHaveBeenCalledTimes(1)
    expect(taskStore.loadTask).toHaveBeenCalledWith('task-1')

    resolveRefresh()
    await Promise.resolve()
  })

  it('ignores malformed and unknown hints without mutating stores', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    handleGlobalEvent(null)
    handleGlobalEvent({ type: 'task.updated' } as never)
    handleGlobalEvent({ type: 'unknown' } as never)
    expect(taskStore.loadTask).not.toHaveBeenCalled()
    expect(sessionStore.fetchSessions).not.toHaveBeenCalled()
  })
})
