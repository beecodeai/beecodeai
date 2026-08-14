import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskResponse } from '@/lib/schemas/tasks-rest'

const updateAutoFollowUp = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ task: { updateAutoFollowUp } }),
}))

import { useTaskStore } from '@/services/task-store'
import { fromApi } from '@/services/task-store-types'

function taskResponse(overrides: Partial<TaskResponse> = {}): TaskResponse {
  return {
    id: 'task-1',
    num: 1,
    repoId: 'repo-1',
    title: 'Task',
    status: 'open',
    agentIds: ['alpha'],
    pausedAgentIds: [],
    executorAgentId: 'alpha',
    reviewerAgentId: 'alpha',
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
  useTaskStore.setState({ tasks: {}, eventLogs: {} })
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
    useTaskStore.setState({ tasks: { 'task-1': fromApi(taskResponse()) } })
    updateAutoFollowUp.mockResolvedValue(
      taskResponse({ autoFollowUpEnabled: true, autoFollowUpLastActivityAt: 200 }),
    )

    await useTaskStore.getState().updateAutoFollowUp('task-1', true)

    expect(updateAutoFollowUp).toHaveBeenCalledWith({
      id: 'task-1',
      enabled: true,
      authorId: 'boss',
      authorType: 'human',
    })
    expect(useTaskStore.getState().tasks['task-1']?.autoFollowUpEnabled).toBe(true)
    expect(useTaskStore.getState().tasks['task-1']?.autoFollowUpLastActivityAt).toBe(200)
  })
})
