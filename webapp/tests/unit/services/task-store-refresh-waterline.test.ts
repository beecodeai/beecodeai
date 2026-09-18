import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskResponse } from '@/lib/schemas/tasks-api'

const getTask = vi.fn()
const getEventsPage = vi.fn()
const repoState = { repos: [] as Array<Record<string, unknown>> }
const agentState = { agents: [] as Array<Record<string, unknown>> }

vi.mock('@/services/repo-store', () => ({ useRepoStore: { getState: () => repoState } }))
vi.mock('@/services/agent-store', () => ({ useAgentStore: { getState: () => agentState } }))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ task: { get: getTask, getEventsPage } }),
}))

import { useTaskStore } from '@/services/task-store'

function taskResponse(overrides: Partial<TaskResponse> = {}): TaskResponse {
  return {
    id: 101,
    num: 1,
    repoId: 201,
    title: 'Task',
    status: 'open',
    agentIds: [1, 2],
    pausedAgentIds: [],
    executorAgentId: 1,
    reviewerAgentId: 2,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: 10,
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    ...overrides,
  }
}

beforeEach(() => {
  repoState.repos = [{ id: 201, repoType: 'git', computerId: null }]
  agentState.agents = [
    { id: 1, computerId: 'computer-a' },
    { id: 2, computerId: 'computer-b' },
  ]
})

afterEach(() => {
  getTask.mockReset()
  getEventsPage.mockReset()
  useTaskStore.setState({ taskById: {}, eventLogs: {} })
  repoState.repos = []
  agentState.agents = []
})

describe('task store refresh waterline', () => {
  it('hydrates the server read watermark when a task is loaded', async () => {
    getTask.mockResolvedValue(taskResponse({ lastEventId: 0, lastReadEventId: 8 }))

    await useTaskStore.getState().loadTask(101)

    expect(useTaskStore.getState().lastReadEventId[101]).toBe(8)
  })

  it('does not let an older refresh overwrite a newer task event', async () => {
    useTaskStore.setState({
      taskById: {
        101: {
          ...taskResponse({ title: 'newer metadata', lastEventId: 12 }),
          repoId: 201,
          title: 'newer metadata',
          agentIds: [1, 2],
          pausedAgentIds: [],
          executorAgentId: 2,
          reviewerAgentId: 2,
          lastEventId: 12,
          parentTaskId: null,
          parentTitle: null,
          relatedIds: [],
          createdAt: 1,
          updatedAt: 12,
          closedAt: null,
          isRecurring: false,
          recurrenceRule: null,
          dtstart: null,
          nextRunAt: null,
          lastTriggeredAt: null,
          recurringAgentIds: [],
        },
      },
    })
    let resolveTask: (value: TaskResponse) => void = () => undefined
    getTask.mockReturnValue(
      new Promise<TaskResponse>((resolve) => {
        resolveTask = resolve
      }),
    )
    getEventsPage.mockResolvedValue({ items: [], nextAfterEventId: 12, hasMore: false })

    const pending = useTaskStore.getState().loadTask(101)
    resolveTask(taskResponse({ title: 'stale refresh', lastEventId: 11 }))
    await pending

    expect(useTaskStore.getState().taskById[101]?.title).toBe('newer metadata')
    expect(useTaskStore.getState().taskById[101]?.executorAgentId).toBe(2)
    expect(useTaskStore.getState().taskById[101]?.lastEventId).toBe(12)
  })

  it('merges refresh events without dropping a same-waterline WebSocket event', async () => {
    useTaskStore.setState({
      taskById: {
        101: {
          ...taskResponse({ lastEventId: 12 }),
          repoId: 201,
          agentIds: [1, 2],
          pausedAgentIds: [],
          executorAgentId: 1,
          reviewerAgentId: 2,
          lastEventId: 12,
          parentTaskId: null,
          parentTitle: null,
          relatedIds: [],
          createdAt: 1,
          updatedAt: 12,
          closedAt: null,
          isRecurring: false,
          recurrenceRule: null,
          dtstart: null,
          nextRunAt: null,
          lastTriggeredAt: null,
          recurringAgentIds: [],
        },
      },
      eventLogs: {
        101: [
          {
            id: 12,
            taskId: 101,
            type: 'task_reopened',
            createdAt: 12,
          },
        ],
      },
    })
    getTask.mockResolvedValue(taskResponse({ lastEventId: 12 }))
    getEventsPage.mockResolvedValue({ items: [], nextAfterEventId: 12, hasMore: false })

    await useTaskStore.getState().loadTask(101)

    expect(useTaskStore.getState().eventLogs[101]?.map((event) => event.id)).toEqual([12])
  })
})
