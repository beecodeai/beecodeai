import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskResponse } from '@/lib/schemas/tasks-api'

const close = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ task: { close } }),
}))

import { useTaskStore } from '@/services/task-store'
import { fromApi } from '@/services/task-store-types'

function taskResponse(overrides: Partial<TaskResponse> = {}): TaskResponse {
  return {
    id: 101,
    num: 1,
    repoId: 201,
    title: 'Task',
    status: 'open',
    agentIds: [1],
    pausedAgentIds: [],
    executorAgentId: 1,
    reviewerAgentId: 1,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: 10,
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    autoFollowUpEnabled: false,
    autoFollowUpLastActivityAt: null,
    ...overrides,
  }
}

afterEach(() => {
  close.mockReset()
  useTaskStore.setState({ taskById: {}, eventLogs: {}, lastSyncedEventId: {} })
})

describe('task-store close', () => {
  it('keeps the per-user watching snapshot returned by task/close', async () => {
    useTaskStore.setState({ taskById: { 101: fromApi(taskResponse({ watching: true })) } })
    close.mockResolvedValue(
      taskResponse({ status: 'closed', lastEventId: 11, watching: true, pinnedAt: null }),
    )

    await useTaskStore.getState().closeTask(101)

    expect(close).toHaveBeenCalledWith({ id: 101, permanent: undefined })
    expect(useTaskStore.getState().taskById[101]?.status).toBe('closed')
    expect(useTaskStore.getState().taskById[101]?.watching).toBe(true)
    expect(useTaskStore.getState().taskById[101]?.pinnedAt).toBeNull()
  })
})
