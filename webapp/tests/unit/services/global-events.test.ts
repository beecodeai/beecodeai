import { beforeEach, describe, expect, it, vi } from 'vitest'

const sessionStore = { fetchSessions: vi.fn() }
const taskStore = { loadTask: vi.fn() }
const computerStore = { refreshComputer: vi.fn() }

vi.mock('@/services/session-store.js', () => ({
  useSessionStore: { getState: () => sessionStore },
}))
vi.mock('@/services/task-store.js', () => ({
  useTaskStore: { getState: () => taskStore },
}))
vi.mock('@/services/computer-store.js', () => ({
  useComputerStore: { getState: () => computerStore },
}))

beforeEach(() => {
  vi.clearAllMocks()
  taskStore.loadTask.mockResolvedValue(undefined)
  sessionStore.fetchSessions.mockResolvedValue(undefined)
  computerStore.refreshComputer.mockResolvedValue(undefined)
})

describe('global-event refresh hints', () => {
  it.each(['task.created', 'task.updated'] as const)(
    '%s refreshes the authoritative Task snapshot instead of applying its payload',
    async (type) => {
      const { handleGlobalEvent } = await import('@/services/global-events.js')
      handleGlobalEvent({ type, taskId: 1 })
      expect(taskStore.loadTask).toHaveBeenCalledWith(1)
    },
  )

  it.each(['session.created', 'session.updated'] as const)(
    '%s refreshes the authoritative Session list instead of applying its payload',
    async (type) => {
      const { handleGlobalEvent } = await import('@/services/global-events.js')
      handleGlobalEvent({ type, sessionId: 11, taskId: 1 })
      expect(sessionStore.fetchSessions).toHaveBeenCalledWith(1)
    },
  )

  it('computer.updated refreshes only the affected Computer', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    handleGlobalEvent({ type: 'computer.updated', computerId: 7 })
    expect(computerStore.refreshComputer).toHaveBeenCalledWith(7)
  })

  it('coalesces in-flight hints and performs one trailing refresh', async () => {
    let resolveFirst: () => void = () => undefined
    taskStore.loadTask
      .mockReturnValueOnce(new Promise<void>((resolve) => (resolveFirst = resolve)))
      .mockResolvedValue(undefined)
    const { handleGlobalEvent } = await import('@/services/global-events.js')

    handleGlobalEvent({ type: 'task.updated', taskId: 1 })
    handleGlobalEvent({ type: 'task.created', taskId: 1 })
    handleGlobalEvent({ type: 'task.updated', taskId: 1 })

    expect(taskStore.loadTask).toHaveBeenCalledTimes(1)
    expect(taskStore.loadTask).toHaveBeenCalledWith(1)

    resolveFirst()
    await Promise.resolve()
    await Promise.resolve()
    expect(taskStore.loadTask).toHaveBeenCalledTimes(2)
  })

  it('ignores malformed and unknown hints without mutating stores', async () => {
    const { handleGlobalEvent } = await import('@/services/global-events.js')
    handleGlobalEvent(null)
    handleGlobalEvent({ type: 'task.updated' } as never)
    handleGlobalEvent({ type: 'unknown' } as never)
    expect(taskStore.loadTask).not.toHaveBeenCalled()
    expect(sessionStore.fetchSessions).not.toHaveBeenCalled()
    expect(computerStore.refreshComputer).not.toHaveBeenCalled()
  })
})
