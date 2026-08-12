import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskResponse } from '@/lib/schemas/tasks-rest'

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
    id: 'task-1',
    num: 1,
    repo_id: 'repo-1',
    title: 'Task',
    status: 'open',
    agent_ids: ['alpha', 'beta'],
    paused_agent_ids: [],
    executor_agent_id: 'alpha',
    reviewer_agent_id: 'beta',
    workflow_stage: 'discussing',
    privileged_mode: false,
    last_event_id: 10,
    created_at: 1,
    updated_at: 1,
    closed_at: null,
    ...overrides,
  }
}

beforeEach(() => {
  repoState.repos = [{ id: 'repo-1', repoType: 'git', computerId: null }]
  agentState.agents = [
    { id: 'alpha', computerId: 'computer-a' },
    { id: 'beta', computerId: 'computer-b' },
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
        'task-1': {
          ...taskResponse(),
          repoId: 'repo-1',
          agentIds: ['alpha', 'beta'],
          pausedAgentIds: [],
          executorAgentId: 'alpha',
          reviewerAgentId: 'beta',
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

    await useTaskStore.getState().assignTaskRole('task-1', 'executor', 'alpha')
    await useTaskStore.getState().assignTaskRole('task-1', 'reviewer', 'beta')

    expect(updateAgents).not.toHaveBeenCalled()
  })

  it('assignTaskRole sends one canonical assign_role change', async () => {
    useTaskStore.setState({
      tasks: {
        'task-1': {
          ...taskResponse(),
          repoId: 'repo-1',
          agentIds: ['alpha', 'beta'],
          pausedAgentIds: [],
          executorAgentId: 'alpha',
          reviewerAgentId: 'beta',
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
    updateAgents.mockResolvedValue(taskResponse({ executor_agent_id: 'beta', last_event_id: 11 }))

    await (useTaskStore.getState() as any).assignTaskRole('task-1', 'executor', 'beta')

    expect(updateAgents).toHaveBeenCalledWith({
      id: 'task-1',
      changes: [{ action: 'assign_role', role: 'executor', to_agent_id: 'beta' }],
      author_id: 'boss',
      author_type: 'human',
    })
    expect(useTaskStore.getState().tasks['task-1']?.executorAgentId).toBe('beta')
  })

  it('pauseTaskAgent sends one canonical pause_agent change', async () => {
    useTaskStore.setState({
      tasks: {
        'task-1': {
          ...taskResponse(),
          repoId: 'repo-1',
          agentIds: ['alpha', 'beta'],
          pausedAgentIds: [],
          executorAgentId: 'alpha',
          reviewerAgentId: 'beta',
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
      taskResponse({ agent_ids: ['beta'], paused_agent_ids: ['alpha'], last_event_id: 11 }),
    )

    await (useTaskStore.getState() as any).pauseTaskAgent('task-1', 'alpha')

    expect(updateAgents).toHaveBeenCalledWith({
      id: 'task-1',
      changes: [{ action: 'pause_agent', agent_id: 'alpha' }],
      author_id: 'boss',
      author_type: 'human',
    })
    expect(useTaskStore.getState().tasks['task-1']?.pausedAgentIds).toEqual(['alpha'])
  })

  it('resumeTaskAgent sends one canonical resume_agent change', async () => {
    useTaskStore.setState({
      tasks: {
        'task-1': {
          ...taskResponse({ agent_ids: ['beta'], paused_agent_ids: ['alpha'] }),
          repoId: 'repo-1',
          agentIds: ['beta'],
          pausedAgentIds: ['alpha'],
          executorAgentId: 'alpha',
          reviewerAgentId: 'beta',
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
      taskResponse({ agent_ids: ['beta', 'alpha'], paused_agent_ids: [], last_event_id: 11 }),
    )

    await (useTaskStore.getState() as any).resumeTaskAgent('task-1', 'alpha')

    expect(updateAgents).toHaveBeenCalledWith({
      id: 'task-1',
      changes: [{ action: 'resume_agent', agent_id: 'alpha' }],
      author_id: 'boss',
      author_type: 'human',
    })
    expect(useTaskStore.getState().tasks['task-1']?.agentIds).toEqual(['beta', 'alpha'])
  })

  it('does not let an older RPC response overwrite a newer task event', async () => {
    useTaskStore.setState({
      tasks: {
        'task-1': {
          ...taskResponse(),
          repoId: 'repo-1',
          agentIds: ['alpha', 'beta'],
          pausedAgentIds: [],
          executorAgentId: 'alpha',
          reviewerAgentId: 'beta',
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

    const pending = (useTaskStore.getState() as any).assignTaskRole('task-1', 'executor', 'beta')
    useTaskStore.getState().applyEvent({
      id: 12,
      task_id: 'task-1',
      type: 'agents_updated',
      author_id: 'boss',
      author_type: 'human',
      created_at: 12,
      changes: [
        { action: 'assign_role', role: 'executor', from_agent_id: 'alpha', to_agent_id: 'beta' },
      ],
    })

    resolveResponse(taskResponse({ executor_agent_id: 'alpha', last_event_id: 11 }))
    await pending

    expect(useTaskStore.getState().tasks['task-1']?.executorAgentId).toBe('beta')
    expect(useTaskStore.getState().tasks['task-1']?.lastEventId).toBe(12)
  })

  it('does not rewrite the Task when WS and RPC carry the same event waterline', async () => {
    useTaskStore.setState({
      tasks: {
        'task-1': {
          ...taskResponse({ title: 'newer metadata', last_event_id: 12 }),
          repoId: 'repo-1',
          title: 'newer metadata',
          agentIds: ['alpha', 'beta'],
          pausedAgentIds: [],
          executorAgentId: 'beta',
          reviewerAgentId: 'beta',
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
        executor_agent_id: 'beta',
        reviewer_agent_id: 'beta',
        last_event_id: 12,
      }),
    )

    await (useTaskStore.getState() as any).assignTaskRole('task-1', 'executor', 'beta')

    expect(useTaskStore.getState().tasks['task-1']?.title).toBe('newer metadata')
    expect(useTaskStore.getState().tasks['task-1']?.lastEventId).toBe(12)
  })

  it('does not let an older refresh overwrite a newer task event', async () => {
    useTaskStore.setState({
      tasks: {
        'task-1': {
          ...taskResponse({ title: 'newer metadata', last_event_id: 12 }),
          repoId: 'repo-1',
          title: 'newer metadata',
          agentIds: ['alpha', 'beta'],
          pausedAgentIds: [],
          executorAgentId: 'beta',
          reviewerAgentId: 'beta',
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

    const pending = useTaskStore.getState().loadTask('task-1')
    resolveTask(taskResponse({ title: 'stale refresh', last_event_id: 11 }))
    await pending

    expect(useTaskStore.getState().tasks['task-1']?.title).toBe('newer metadata')
    expect(useTaskStore.getState().tasks['task-1']?.executorAgentId).toBe('beta')
    expect(useTaskStore.getState().tasks['task-1']?.lastEventId).toBe(12)
  })

  it('merges refresh events without dropping a same-waterline WebSocket event', async () => {
    useTaskStore.setState({
      tasks: {
        'task-1': {
          ...taskResponse({ last_event_id: 12 }),
          repoId: 'repo-1',
          agentIds: ['alpha', 'beta'],
          pausedAgentIds: [],
          executorAgentId: 'alpha',
          reviewerAgentId: 'beta',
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
        'task-1': [
          {
            id: 12,
            task_id: 'task-1',
            type: 'task_reopened',
            author_id: 'boss',
            author_type: 'human',
            created_at: 12,
          },
        ],
      },
    })
    getTask.mockResolvedValue(taskResponse({ last_event_id: 12 }))
    getEvents.mockResolvedValue([
      {
        id: 11,
        task_id: 'task-1',
        type: 'task_closed',
        author_id: 'boss',
        author_type: 'human',
        created_at: 11,
      },
      {
        id: 12,
        task_id: 'task-1',
        type: 'task_reopened',
        author_id: 'boss',
        author_type: 'human',
        created_at: 12,
      },
    ])

    await useTaskStore.getState().loadTask('task-1')

    expect(useTaskStore.getState().eventLogs['task-1']?.map((event) => event.id)).toEqual([11, 12])
  })

  it('serializes mutations for the same task', async () => {
    useTaskStore.setState({
      tasks: {
        'task-1': {
          ...taskResponse(),
          repoId: 'repo-1',
          agentIds: ['alpha', 'beta'],
          pausedAgentIds: [],
          executorAgentId: 'alpha',
          reviewerAgentId: 'beta',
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

    const first = (useTaskStore.getState() as any).pauseTaskAgent('task-1', 'alpha')
    const second = (useTaskStore.getState() as any).resumeTaskAgent('task-1', 'alpha')

    await vi.waitFor(() => expect(updateAgents).toHaveBeenCalledTimes(1))
    resolveFirst(
      taskResponse({ agent_ids: ['beta'], paused_agent_ids: ['alpha'], last_event_id: 11 }),
    )
    await first
    await vi.waitFor(() => expect(updateAgents).toHaveBeenCalledTimes(2))
    resolveSecond(
      taskResponse({ agent_ids: ['beta', 'alpha'], paused_agent_ids: [], last_event_id: 12 }),
    )
    await second

    expect(useTaskStore.getState().tasks['task-1']?.agentIds).toEqual(['beta', 'alpha'])
  })
  it('rejects a local_path final membership mismatch without sending a mutation', async () => {
    repoState.repos = [{ id: 'repo-1', repoType: 'local_path', computerId: 'computer-a' }]
    agentState.agents = [
      { id: 'alpha', computerId: 'computer-a' },
      { id: 'beta', computerId: 'computer-b' },
    ]
    useTaskStore.setState({
      tasks: {
        'task-1': {
          ...taskResponse({ agent_ids: ['alpha'], paused_agent_ids: [] }),
          repoId: 'repo-1',
          agentIds: ['alpha'],
          pausedAgentIds: [],
          executorAgentId: 'alpha',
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

    await expect(
      useTaskStore.getState().assignTaskRole('task-1', 'reviewer', 'beta'),
    ).rejects.toMatchObject({
      code: 'RepoComputerMismatch',
    })
    expect(updateAgents).not.toHaveBeenCalled()
  })
})
