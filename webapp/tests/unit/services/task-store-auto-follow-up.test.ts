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
    repo_id: 'repo-1',
    title: 'Task',
    status: 'open',
    agent_ids: ['alpha'],
    paused_agent_ids: [],
    executor_agent_id: 'alpha',
    reviewer_agent_id: 'alpha',
    workflow_stage: 'discussing',
    privileged_mode: false,
    last_event_id: 10,
    created_at: 1,
    updated_at: 1,
    closed_at: null,
    auto_follow_up_enabled: false,
    auto_follow_up_last_activity_at: null,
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
      taskResponse({ auto_follow_up_enabled: true, auto_follow_up_last_activity_at: 123 }),
    )

    expect(task.autoFollowUpEnabled).toBe(true)
    expect(task.autoFollowUpLastActivityAt).toBe(123)
  })

  it('lets Boss toggle auto follow-up and stores the returned snapshot', async () => {
    useTaskStore.setState({ tasks: { 'task-1': fromApi(taskResponse()) } })
    updateAutoFollowUp.mockResolvedValue(
      taskResponse({ auto_follow_up_enabled: true, auto_follow_up_last_activity_at: 200 }),
    )

    await useTaskStore.getState().updateAutoFollowUp('task-1', true)

    expect(updateAutoFollowUp).toHaveBeenCalledWith({
      id: 'task-1',
      enabled: true,
      author_id: 'boss',
      author_type: 'human',
    })
    expect(useTaskStore.getState().tasks['task-1']?.autoFollowUpEnabled).toBe(true)
    expect(useTaskStore.getState().tasks['task-1']?.autoFollowUpLastActivityAt).toBe(200)
  })
})
