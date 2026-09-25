import { describe, expect, it } from 'vitest'
import type { TaskResponse } from '@/lib/schemas/tasks-api'
import { fromApi } from '@/services/task-store-types'

describe('fromApi: canonical Task snapshot mapping', () => {
  const baseTask: TaskResponse = {
    id: 'task-1',
    num: 1,
    repoId: 'repo-1',
    title: 'test',
    status: 'open',
    agentIds: [],
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: null,
    createdAt: 1000,
    updatedAt: 1000,
    closedAt: null,
  }

  it('keeps an omitted description undefined so list merges preserve cached detail', () => {
    expect(fromApi({ ...baseTask, description: undefined }).description).toBeUndefined()
  })

  it('preserves an explicit description', () => {
    expect(fromApi({ ...baseTask, description: '任务描述' }).description).toBe('任务描述')
  })

  it('does not guess missing roles from member order', () => {
    const config = fromApi({
      ...baseTask,
      agentIds: ['alpha', 'beta'],
      pausedAgentIds: [],
      executorAgentId: null,
      reviewerAgentId: null,
    })

    expect(config.executorAgentId).toBeNull()
    expect(config.reviewerAgentId).toBeNull()
  })
})
