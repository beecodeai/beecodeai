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
  repo_id: 'repo-1',
  title: 'Task',
  status: 'open' as const,
  agent_ids: [],
  paused_agent_ids: [],
  executor_agent_id: null,
  reviewer_agent_id: null,
  workflow_stage: 'discussing' as const,
  privileged_mode: false,
  last_event_id: 12,
  created_at: 1,
  updated_at: 2,
  closed_at: null,
}

beforeEach(() => {
  get.mockReset().mockResolvedValue(task)
  getEvents.mockReset()
  useTaskStore.setState({ tasks: {}, eventLogs: {} })
})

describe('Task HTTP snapshot cursor', () => {
  it('continues after_event_id pages until the central projection waterline is reached', async () => {
    getEvents
      .mockResolvedValueOnce([
        {
          id: 10,
          task_id: 'task-1',
          type: 'comment',
          author_id: 'boss',
          author_type: 'human',
          created_at: 10,
          content: 'a',
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 12,
          task_id: 'task-1',
          type: 'comment',
          author_id: 'boss',
          author_type: 'human',
          created_at: 12,
          content: 'b',
        },
      ])

    await useTaskStore.getState().loadTask('task-1')

    expect(getEvents).toHaveBeenNthCalledWith(1, { task_id: 'task-1', after_event_id: 0 })
    expect(getEvents).toHaveBeenNthCalledWith(2, { task_id: 'task-1', after_event_id: 10 })
    expect(useTaskStore.getState().eventLogs['task-1']?.map((event) => event.id)).toEqual([10, 12])
  })

  it('reopen starts from an HTTP snapshot and does not require a notification', async () => {
    getEvents.mockResolvedValueOnce([
      {
        id: 12,
        task_id: 'task-1',
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        created_at: 12,
        content: 'snapshot',
      },
    ])
    await useTaskStore.getState().loadTask('task-1')
    expect(useTaskStore.getState().eventLogs['task-1']?.[0]?.id).toBe(12)
  })
})
