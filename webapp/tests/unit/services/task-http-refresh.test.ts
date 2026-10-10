import { beforeEach, describe, expect, it, vi } from 'vitest'

const get = vi.fn()
const getEventsPage = vi.fn()
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ task: { get, getEventsPage } }),
}))
vi.mock('@/services/agent-store', () => ({ useAgentStore: { getState: () => ({ agents: [] }) } }))
vi.mock('@/services/repo-store', () => ({
  useRepoStore: { getState: () => ({ repos: [{ id: 1 }] }) },
}))

import { useTaskStore } from '@/services/task-store'

const task = {
  id: 1,
  repoId: 1,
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
  getEventsPage.mockReset()
  useTaskStore.setState({ taskById: {}, eventLogs: {}, lastSyncedEventId: {} })
})

describe('Task HTTP snapshot cursor', () => {
  it('continues afterEventId pages until the central projection waterline is reached', async () => {
    getEventsPage
      .mockResolvedValueOnce({
        items: [
          {
            id: 10,
            taskId: 'task-1',
            type: 'comment',
            authorId: 'boss',
            authorType: 'user',
            createdAt: 10,
            content: 'a',
          },
        ],
        nextAfterEventId: 10,
        hasMore: true,
      })
      .mockResolvedValueOnce({
        items: [
          {
            id: 12,
            taskId: 'task-1',
            type: 'comment',
            authorId: 'boss',
            authorType: 'user',
            createdAt: 12,
            content: 'b',
          },
        ],
        nextAfterEventId: 12,
        hasMore: false,
      })

    await useTaskStore.getState().loadTask(1)

    expect(getEventsPage).toHaveBeenNthCalledWith(1, {
      taskId: 1,
      afterEventId: 0,
      throughEventId: 12,
    })
    expect(getEventsPage).toHaveBeenNthCalledWith(2, {
      taskId: 1,
      afterEventId: 10,
      throughEventId: 12,
    })
    expect(useTaskStore.getState().eventLogs[1]?.map((event) => event.id)).toEqual([10, 12])
  })

  it('reopen starts from an HTTP snapshot and does not require a notification', async () => {
    getEventsPage.mockResolvedValueOnce({
      items: [
        {
          id: 12,
          taskId: 'task-1',
          type: 'comment',
          authorId: 'boss',
          authorType: 'user',
          createdAt: 12,
          content: 'snapshot',
        },
      ],
      nextAfterEventId: 12,
      hasMore: false,
    })
    await useTaskStore.getState().loadTask(1)
    expect(useTaskStore.getState().eventLogs[1]?.[0]?.id).toBe(12)
  })

  it('moves a Task between open and closed page indexes on point refresh', async () => {
    useTaskStore.setState({
      taskById: { 1: task },
      openTaskIds: [1],
      closedPageIds: [],
      closedQueryRepoIds: null,
      closedLoaded: true,
      closedTotal: 0,
    })
    get.mockResolvedValueOnce({
      ...task,
      status: 'closed',
      lastEventId: 13,
      updatedAt: 3,
      closedAt: 3,
    })
    await useTaskStore.getState().refreshTaskMetadata(1)
    expect(useTaskStore.getState()).toMatchObject({
      openTaskIds: [],
      closedPageIds: [1],
      closedTotal: 1,
    })

    get.mockResolvedValueOnce({
      ...task,
      lastEventId: 14,
      updatedAt: 4,
    })
    await useTaskStore.getState().refreshTaskMetadata(1)
    expect(useTaskStore.getState()).toMatchObject({
      openTaskIds: [1],
      closedPageIds: [],
      closedTotal: 0,
    })
  })

  it('moves a loaded Task between indexes when detail history is refreshed', async () => {
    useTaskStore.setState({
      taskById: { 1: task },
      openTaskIds: [1],
      closedPageIds: [],
      closedQueryRepoIds: null,
      closedLoaded: true,
      closedTotal: 0,
      eventLogs: { 1: [] },
    })
    get.mockResolvedValueOnce({
      ...task,
      status: 'closed',
      lastEventId: 13,
      updatedAt: 3,
      closedAt: 3,
    })
    getEventsPage.mockResolvedValueOnce({
      items: [
        {
          id: 13,
          taskId: 1,
          type: 'workflow_changed',
          authorId: 1,
          authorType: 'user',
          createdAt: 3,
          oldStage: 'acceptance',
          newStage: 'done',
        },
      ],
      nextAfterEventId: 13,
      hasMore: false,
    })
    await useTaskStore.getState().loadTask(1)
    expect(useTaskStore.getState()).toMatchObject({
      openTaskIds: [],
      closedPageIds: [1],
      closedTotal: 1,
    })

    get.mockResolvedValueOnce({
      ...task,
      lastEventId: 14,
      updatedAt: 4,
    })
    getEventsPage.mockResolvedValueOnce({
      items: [
        {
          id: 14,
          taskId: 1,
          type: 'workflow_changed',
          authorId: 1,
          authorType: 'user',
          createdAt: 4,
          oldStage: 'done',
          newStage: 'discussing',
        },
      ],
      nextAfterEventId: 14,
      hasMore: false,
    })
    await useTaskStore.getState().loadTask(1)
    expect(useTaskStore.getState()).toMatchObject({
      openTaskIds: [1],
      closedPageIds: [],
      closedTotal: 0,
    })
  })
})
