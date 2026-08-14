import { beforeEach, describe, expect, it, vi } from 'vitest'

const get = vi.fn()
const getEvents = vi.fn()
vi.mock('@/services/agent-client', () => ({ getClient: () => ({ task: { get, getEvents } }) }))
vi.mock('@/services/agent-store', () => ({ useAgentStore: { getState: () => ({ agents: [] }) } }))
vi.mock('@/services/repo-store', () => ({ useRepoStore: { getState: () => ({ repos: [] }) } }))

import { useTaskStore } from '@/services/task-store'

const task = {
  id: 'task-1',
  num: 1,
  repoId: 'repo-1',
  title: 'Task',
  status: 'open' as const,
  agentIds: [],
  pausedAgentIds: [],
  executorAgentId: null,
  reviewerAgentId: null,
  workflowStage: 'discussing' as const,
  privilegedMode: false,
  lastEventId: 12,
  createdAt: 1,
  updatedAt: 2,
  closedAt: null,
}

beforeEach(() => {
  get.mockReset().mockResolvedValue(task)
  getEvents.mockReset()
  useTaskStore.setState({ tasks: {}, eventLogs: {} })
})

describe('Task HTTP snapshot cursor', () => {
  it('continues afterEventId pages until the central projection waterline is reached', async () => {
    getEvents
      .mockResolvedValueOnce([
        {
          id: 10,
          taskId: 'task-1',
          type: 'comment',
          authorId: 'boss',
          authorType: 'human',
          createdAt: 10,
          content: 'a',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 12,
          taskId: 'task-1',
          type: 'comment',
          authorId: 'boss',
          authorType: 'human',
          createdAt: 12,
          content: 'b',
        },
      ])

    await useTaskStore.getState().loadTask('task-1')

    expect(getEvents).toHaveBeenNthCalledWith(1, { taskId: 'task-1', afterEventId: 0 })
    expect(getEvents).toHaveBeenNthCalledWith(2, { taskId: 'task-1', afterEventId: 10 })
    expect(useTaskStore.getState().eventLogs['task-1']?.map((event) => event.id)).toEqual([10, 12])
  })

  it('reopen starts from an HTTP snapshot and does not require a notification', async () => {
    getEvents.mockResolvedValueOnce([
      {
        id: 12,
        taskId: 'task-1',
        type: 'comment',
        authorId: 'boss',
        authorType: 'human',
        createdAt: 12,
        content: 'snapshot',
      },
    ])
    await useTaskStore.getState().loadTask('task-1')
    expect(useTaskStore.getState().eventLogs['task-1']?.[0]?.id).toBe(12)
  })
})
