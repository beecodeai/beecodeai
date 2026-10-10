import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskResponse } from '@/lib/schemas/tasks-api'

const updateAutoFollowUp = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ task: { updateAutoFollowUp } }),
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
  updateAutoFollowUp.mockReset()
  useTaskStore.setState({ taskById: {}, eventLogs: {}, lastSyncedEventId: {} })
})

describe('task-store auto follow-up', () => {
  it('maps persisted auto follow-up fields from Server snapshots', () => {
    const task = fromApi(
      taskResponse({ autoFollowUpEnabled: true, autoFollowUpLastActivityAt: 123 }),
    )

    expect(task.autoFollowUpEnabled).toBe(true)
    expect(task.autoFollowUpLastActivityAt).toBe(123)
  })

  it('lets Boss toggle auto follow-up and stores the returned snapshot', async () => {
    useTaskStore.setState({ taskById: { 101: fromApi(taskResponse()) } })
    updateAutoFollowUp.mockResolvedValue(
      taskResponse({ autoFollowUpEnabled: true, autoFollowUpLastActivityAt: 200 }),
    )

    await useTaskStore.getState().updateAutoFollowUp(101, true)

    expect(updateAutoFollowUp).toHaveBeenCalledWith({
      id: 101,
      enabled: true,
    })
    expect(useTaskStore.getState().taskById[101]?.autoFollowUpEnabled).toBe(true)
    expect(useTaskStore.getState().taskById[101]?.autoFollowUpLastActivityAt).toBe(200)
  })
})
