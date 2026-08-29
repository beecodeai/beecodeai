import { beforeEach, describe, expect, it, vi } from 'vitest'

const sessionStore = {
  latestSummaryLoadedTaskIds: {} as Record<number, boolean>,
  fetchLatestSessionSummaries: vi.fn(),
  refreshSession: vi.fn(),
}
const taskStore = {
  eventLogs: {} as Record<string, unknown[]>,
  taskById: { 1: { status: 'open' } } as Record<number, { status: 'open' | 'closed' }>,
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
  taskStore.taskById = { 1: { status: 'open' } }
  sessionStore.latestSummaryLoadedTaskIds = {}
  taskStore.loadTask.mockResolvedValue(undefined)
  taskStore.refreshTaskMetadata.mockResolvedValue(undefined)
  sessionStore.fetchLatestSessionSummaries.mockResolvedValue(undefined)
  sessionStore.refreshSession.mockResolvedValue(undefined)
  computerStore.refreshComputer.mockResolvedValue(undefined)
})

describe('global-event refresh hints', () => {
  it.each(['task.created', 'task.updated'] as const)(
    '%s refreshes Task metadata and the missing Session summary',
    async (type) => {
      handleGlobalEvent({ type, taskId: 1 })
      expect(taskStore.refreshTaskMetadata).toHaveBeenCalledWith(1)
      expect(taskStore.loadTask).not.toHaveBeenCalled()
      await vi.waitFor(() =>
        expect(sessionStore.fetchLatestSessionSummaries).toHaveBeenCalledWith([1]),
      )
    },
  )

  it('catches up events when the Task detail is cached', async () => {
    taskStore.eventLogs = { 1: [] }
    handleGlobalEvent({ type: 'task.updated', taskId: 1 })
    expect(taskStore.loadTask).toHaveBeenCalledWith(1)
    await vi.waitFor(() =>
      expect(sessionStore.fetchLatestSessionSummaries).toHaveBeenCalledWith([1]),
    )
  })

  it('session.created refreshes one Session into the known latest projection', () => {
    handleGlobalEvent({ type: 'session.created', sessionId: 11, taskId: 1 })
    expect(sessionStore.refreshSession).toHaveBeenCalledWith(11, {
      updateLatestWhenSummaryUnknown: true,
    })
  })

  it('session.updated preserves the authoritative-summary guard', () => {
    handleGlobalEvent({ type: 'session.updated', sessionId: 11, taskId: 1 })
    expect(sessionStore.refreshSession).toHaveBeenCalledWith(11, {
      updateLatestWhenSummaryUnknown: false,
    })
  })

  it('does not reload a known Session summary', async () => {
    sessionStore.latestSummaryLoadedTaskIds = { 1: true }
    handleGlobalEvent({ type: 'task.updated', taskId: 1 })
    await vi.waitFor(() => expect(taskStore.refreshTaskMetadata).toHaveBeenCalledWith(1))
    expect(sessionStore.fetchLatestSessionSummaries).not.toHaveBeenCalled()
  })

  it('does not load Session summaries for closed Tasks', async () => {
    taskStore.taskById = { 1: { status: 'closed' } }
    handleGlobalEvent({ type: 'task.updated', taskId: 1 })
    await vi.waitFor(() => expect(taskStore.refreshTaskMetadata).toHaveBeenCalledWith(1))
    expect(sessionStore.fetchLatestSessionSummaries).not.toHaveBeenCalled()
  })

  it('computer.updated refreshes only the affected Computer', () => {
    handleGlobalEvent({ type: 'computer.updated', computerId: 7 })
    expect(computerStore.refreshComputer).toHaveBeenCalledWith(7)
  })
})

import { handleGlobalEvent } from '@/services/global-events.js'
