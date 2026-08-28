import { beforeEach, describe, expect, it, vi } from 'vitest'

const sessionStore = { refreshSession: vi.fn() }
const taskStore = {
  eventLogs: {} as Record<string, unknown[]>,
  loadTask: vi.fn(),
  refreshTaskMetadata: vi.fn(),
}
const computerStore = { refreshComputer: vi.fn() }

vi.mock('@/services/session-store.js', () => ({
  useSessionStore: { getState: () => sessionStore },
}))
vi.mock('@/services/task-store.js', () => ({ useTaskStore: { getState: () => taskStore } }))
vi.mock('@/services/computer-store.js', () => ({
  useComputerStore: { getState: () => computerStore },
}))

beforeEach(() => {
  vi.clearAllMocks()
  taskStore.eventLogs = {}
  taskStore.loadTask.mockResolvedValue(undefined)
  taskStore.refreshTaskMetadata.mockResolvedValue(undefined)
  sessionStore.refreshSession.mockResolvedValue(undefined)
  computerStore.refreshComputer.mockResolvedValue(undefined)
})

describe('global-event refresh hints', () => {
  it.each(['task.created', 'task.updated'] as const)('%s refreshes only Task metadata', (type) => {
    handleGlobalEvent({ type, taskId: 1 })
    expect(taskStore.refreshTaskMetadata).toHaveBeenCalledWith(1)
    expect(taskStore.loadTask).not.toHaveBeenCalled()
  })

  it('catches up events only when the Task detail is cached', () => {
    taskStore.eventLogs = { 1: [] }
    handleGlobalEvent({ type: 'task.updated', taskId: 1 })
    expect(taskStore.loadTask).toHaveBeenCalledWith(1)
  })

  it.each(['session.created', 'session.updated'] as const)('%s refreshes one Session', (type) => {
    handleGlobalEvent({ type, sessionId: 11, taskId: 1 })
    expect(sessionStore.refreshSession).toHaveBeenCalledWith(11)
  })

  it('computer.updated refreshes only the affected Computer', () => {
    handleGlobalEvent({ type: 'computer.updated', computerId: 7 })
    expect(computerStore.refreshComputer).toHaveBeenCalledWith(7)
  })
})

import { handleGlobalEvent } from '@/services/global-events.js'
