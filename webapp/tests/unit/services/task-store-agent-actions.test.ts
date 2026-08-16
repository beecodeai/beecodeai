import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskResponse } from '@/lib/schemas/tasks-api'

const updateAgents = vi.fn()
const getTask = vi.fn()
const getEvents = vi.fn()
const repoState = { repos: [] as Array<Record<string, unknown>> }
const agentState = { agents: [] as Array<Record<string, unknown>> }

vi.mock('@/services/repo-store', () => ({ useRepoStore: { getState: () => repoState } }))
vi.mock('@/services/agent-store', () => ({ useAgentStore: { getState: () => agentState } }))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ task: { updateAgents, get: getTask, getEvents } }),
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
  updateAgents.mockReset()
  getTask.mockReset()
  getEvents.mockReset()
  useTaskStore.setState({ tasks: {}, eventLogs: {} })
  repoState.repos = []
  agentState.agents = []
})

describe('task-store agent management actions', () => {
  it('does not call updateAgents when the latest Task already has the requested role', async () => {
    useTaskStore.setState({
      tasks: {
        101: {
          ...taskResponse(),
          repoId: 201,
          agentIds: [1, 2],
          pausedAgentIds: [],
          executorAgentId: 1,
          reviewerAgentId: 2,
          parentId: null,
          relatedIds: [],
          createdAt: 1,
          updatedAt: 1,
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

    await useTaskStore.getState().assignTaskRole(101, 'executor', 1)
    await useTaskStore.getState().assignTaskRole(101, 'reviewer', 2)

    expect(updateAgents).not.toHaveBeenCalled()
  })

  it('assignTaskRole sends one canonical assign_role change', async () => {
    useTaskStore.setState({
      tasks: {
        101: {
          ...taskResponse(),
          repoId: 201,
          agentIds: [1, 2],
          pausedAgentIds: [],
          executorAgentId: 1,
          reviewerAgentId: 2,
          parentId: null,
          relatedIds: [],
          createdAt: 1,
          updatedAt: 1,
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
    updateAgents.mockResolvedValue(taskResponse({ executorAgentId: 2, lastEventId: 11 }))

    await (useTaskStore.getState() as any).assignTaskRole(101, 'executor', 2)

    expect(updateAgents).toHaveBeenCalledWith({
      id: 101,
      changes: [{ action: 'assign_role', role: 'executor', toAgentId: 2 }],
    })
    expect(useTaskStore.getState().tasks[101]?.executorAgentId).toBe(2)
  })

  it('pauseTaskAgent sends one canonical pause_agent change', async () => {
    useTaskStore.setState({
      tasks: {
        101: {
          ...taskResponse(),
          repoId: 201,
          agentIds: [1, 2],
          pausedAgentIds: [],
          executorAgentId: 1,
          reviewerAgentId: 2,
          parentId: null,
          relatedIds: [],
          createdAt: 1,
          updatedAt: 1,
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
    updateAgents.mockResolvedValue(
      taskResponse({ agentIds: [2], pausedAgentIds: [1], lastEventId: 11 }),
    )

    await (useTaskStore.getState() as any).pauseTaskAgent(101, 1)

    expect(updateAgents).toHaveBeenCalledWith({
      id: 101,
      changes: [{ action: 'pause_agent', agentId: 1 }],
    })
    expect(useTaskStore.getState().tasks[101]?.pausedAgentIds).toEqual([1])
  })

  it('resumeTaskAgent sends one canonical resume_agent change', async () => {
    useTaskStore.setState({
      tasks: {
        101: {
          ...taskResponse({ agentIds: [2], pausedAgentIds: [1] }),
          repoId: 201,
          agentIds: [2],
          pausedAgentIds: [1],
          executorAgentId: 1,
          reviewerAgentId: 2,
          parentId: null,
          relatedIds: [],
          createdAt: 1,
          updatedAt: 1,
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
    updateAgents.mockResolvedValue(
      taskResponse({ agentIds: [2, 1], pausedAgentIds: [], lastEventId: 11 }),
    )

    await (useTaskStore.getState() as any).resumeTaskAgent(101, 1)

    expect(updateAgents).toHaveBeenCalledWith({
      id: 101,
      changes: [{ action: 'resume_agent', agentId: 1 }],
    })
    expect(useTaskStore.getState().tasks[101]?.agentIds).toEqual([2, 1])
  })

  it('does not let an older RPC response overwrite a newer task event', async () => {
    useTaskStore.setState({
      tasks: {
        101: {
          ...taskResponse(),
          repoId: 201,
          agentIds: [1, 2],
          pausedAgentIds: [],
          executorAgentId: 1,
          reviewerAgentId: 2,
          parentId: null,
          relatedIds: [],
          createdAt: 1,
          updatedAt: 1,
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
    let resolveResponse: (value: TaskResponse) => void = () => undefined
    updateAgents.mockReturnValue(
      new Promise<TaskResponse>((resolve) => {
        resolveResponse = resolve
      }),
    )

    const pending = (useTaskStore.getState() as any).assignTaskRole(101, 'executor', 2)
    useTaskStore.getState().applyEvent({
      id: 12,
      taskId: 101,
      type: 'agents_updated',
      createdAt: 12,
      changes: [{ action: 'assign_role', role: 'executor', fromAgentId: 1, toAgentId: 2 }],
    })

    resolveResponse(taskResponse({ executorAgentId: 1, lastEventId: 11 }))
    await pending

    expect(useTaskStore.getState().tasks[101]?.executorAgentId).toBe(2)
    expect(useTaskStore.getState().tasks[101]?.lastEventId).toBe(12)
  })

  it('does not rewrite the Task when WS and RPC carry the same event waterline', async () => {
    useTaskStore.setState({
      tasks: {
        101: {
          ...taskResponse({ title: 'newer metadata', lastEventId: 12 }),
          repoId: 201,
          title: 'newer metadata',
          agentIds: [1, 2],
          pausedAgentIds: [],
          executorAgentId: 2,
          reviewerAgentId: 2,
          lastEventId: 12,
          parentId: null,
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
    updateAgents.mockResolvedValue(
      taskResponse({
        title: 'stale metadata',
        executorAgentId: 2,
        reviewerAgentId: 2,
        lastEventId: 12,
      }),
    )

    await (useTaskStore.getState() as any).assignTaskRole(101, 'executor', 2)

    expect(useTaskStore.getState().tasks[101]?.title).toBe('newer metadata')
    expect(useTaskStore.getState().tasks[101]?.lastEventId).toBe(12)
  })

  it('does not let an older refresh overwrite a newer task event', async () => {
    useTaskStore.setState({
      tasks: {
        101: {
          ...taskResponse({ title: 'newer metadata', lastEventId: 12 }),
          repoId: 201,
          title: 'newer metadata',
          agentIds: [1, 2],
          pausedAgentIds: [],
          executorAgentId: 2,
          reviewerAgentId: 2,
          lastEventId: 12,
          parentId: null,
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
    getEvents.mockResolvedValue([])

    const pending = useTaskStore.getState().loadTask(101)
    resolveTask(taskResponse({ title: 'stale refresh', lastEventId: 11 }))
    await pending

    expect(useTaskStore.getState().tasks[101]?.title).toBe('newer metadata')
    expect(useTaskStore.getState().tasks[101]?.executorAgentId).toBe(2)
    expect(useTaskStore.getState().tasks[101]?.lastEventId).toBe(12)
  })

  it('merges refresh events without dropping a same-waterline WebSocket event', async () => {
    useTaskStore.setState({
      tasks: {
        101: {
          ...taskResponse({ lastEventId: 12 }),
          repoId: 201,
          agentIds: [1, 2],
          pausedAgentIds: [],
          executorAgentId: 1,
          reviewerAgentId: 2,
          lastEventId: 12,
          parentId: null,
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
    getEvents.mockResolvedValue([
      {
        id: 11,
        taskId: 101,
        type: 'task_closed',
        createdAt: 11,
      },
      {
        id: 12,
        taskId: 101,
        type: 'task_reopened',
        createdAt: 12,
      },
    ])

    await useTaskStore.getState().loadTask(101)

    expect(useTaskStore.getState().eventLogs[101]?.map((event) => event.id)).toEqual([11, 12])
  })

  it('serializes mutations for the same task', async () => {
    useTaskStore.setState({
      tasks: {
        101: {
          ...taskResponse(),
          repoId: 201,
          agentIds: [1, 2],
          pausedAgentIds: [],
          executorAgentId: 1,
          reviewerAgentId: 2,
          parentId: null,
          relatedIds: [],
          createdAt: 1,
          updatedAt: 1,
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
    let resolveFirst: (value: TaskResponse) => void = () => undefined
    let resolveSecond: (value: TaskResponse) => void = () => undefined
    updateAgents
      .mockReturnValueOnce(
        new Promise<TaskResponse>((resolve) => {
          resolveFirst = resolve
        }),
      )
      .mockReturnValueOnce(
        new Promise<TaskResponse>((resolve) => {
          resolveSecond = resolve
        }),
      )

    const first = (useTaskStore.getState() as any).pauseTaskAgent(101, 1)
    const second = (useTaskStore.getState() as any).resumeTaskAgent(101, 1)

    await vi.waitFor(() => expect(updateAgents).toHaveBeenCalledTimes(1))
    resolveFirst(taskResponse({ agentIds: [2], pausedAgentIds: [1], lastEventId: 11 }))
    await first
    await vi.waitFor(() => expect(updateAgents).toHaveBeenCalledTimes(2))
    resolveSecond(taskResponse({ agentIds: [2, 1], pausedAgentIds: [], lastEventId: 12 }))
    await second

    expect(useTaskStore.getState().tasks[101]?.agentIds).toEqual([2, 1])
  })
  it('rejects a localPath final membership mismatch without sending a mutation', async () => {
    repoState.repos = [{ id: 201, repoType: 'local_path', computerId: 'computer-a' }]
    agentState.agents = [
      { id: 1, computerId: 'computer-a' },
      { id: 2, computerId: 'computer-b' },
    ]
    useTaskStore.setState({
      tasks: {
        101: {
          ...taskResponse({ agentIds: [1], pausedAgentIds: [] }),
          repoId: 201,
          agentIds: [1],
          pausedAgentIds: [],
          executorAgentId: 1,
          reviewerAgentId: null,
          parentId: null,
          relatedIds: [],
          createdAt: 1,
          updatedAt: 1,
          closedAt: null,
          isRecurring: false,
          recurrenceRule: null,
          dtstart: null,
          nextRunAt: null,
          lastTriggeredAt: null,
          recurringAgentIds: [],
          autoFollowUpEnabled: false,
          autoFollowUpLastActivityAt: null,
        },
      },
    })

    await expect(useTaskStore.getState().assignTaskRole(101, 'reviewer', 2)).rejects.toMatchObject({
      code: 'RepoComputerMismatch',
    })
    expect(updateAgents).not.toHaveBeenCalled()
  })
})
