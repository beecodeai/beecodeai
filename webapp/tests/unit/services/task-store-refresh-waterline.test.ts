import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskResponse } from '@/lib/schemas/tasks-api'

const getTask = vi.fn()
const getEventsPage = vi.fn()
const listPage = vi.fn()
const markReadThrough = vi.fn()
const repoState = { repos: [] as Array<Record<string, unknown>> }
const agentState = { agents: [] as Array<Record<string, unknown>> }

vi.mock('@/services/repo-store', () => ({ useRepoStore: { getState: () => repoState } }))
vi.mock('@/services/agent-store', () => ({ useAgentStore: { getState: () => agentState } }))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    task: { get: getTask, getEventsPage, listPage, markReadThrough },
  }),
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

function commentEvent() {
  return {
    id: 10,
    taskId: 101,
    type: 'comment' as const,
    authorId: null,
    authorType: 'user' as const,
    createdAt: 10,
    content: 'x',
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
  listPage.mockReset()
  markReadThrough.mockReset()
  useTaskStore.setState({
    taskById: {},
    eventLogs: {},
    lastReadEventId: {},
    lastReadEventAt: {},
    lastSyncedEventId: {},
  })
  repoState.repos = []
  agentState.agents = []
})

describe('task store refresh waterline', () => {
  it('hydrates the server read watermark when a task is loaded', async () => {
    getTask.mockResolvedValue(
      taskResponse({ lastEventId: 0, lastReadEventId: 8, lastReadEventAt: 80 }),
    )

    await useTaskStore.getState().loadTask(101)

    expect(useTaskStore.getState().lastReadEventId[101]).toBe(8)
    expect(useTaskStore.getState().lastReadEventAt[101]).toBe(80)
  })

  it('advances the read time with the winning watermark', async () => {
    useTaskStore.setState({
      lastReadEventId: { 101: 5 },
      lastReadEventAt: { 101: 50 },
      lastSyncedEventId: { 101: 10 },
    })
    getTask.mockResolvedValue(
      taskResponse({ lastEventId: 10, lastReadEventId: 8, lastReadEventAt: 80 }),
    )
    getEventsPage.mockResolvedValue({ items: [], nextAfterEventId: 10, hasMore: false })

    await useTaskStore.getState().loadTask(101)

    expect(useTaskStore.getState().lastReadEventId[101]).toBe(8)
    expect(useTaskStore.getState().lastReadEventAt[101]).toBe(80)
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
      lastSyncedEventId: { 101: 11 },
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
      lastSyncedEventId: { 101: 12 },
    })
    getTask.mockResolvedValue(taskResponse({ lastEventId: 12 }))
    getEventsPage.mockResolvedValue({ items: [], nextAfterEventId: 12, hasMore: false })

    await useTaskStore.getState().loadTask(101)

    expect(useTaskStore.getState().eventLogs[101]?.map((event) => event.id)).toEqual([12])
  })
})

describe('server read watermark snapshots are monotonic', () => {
  it('loadTask does not regress a newer local read watermark', async () => {
    useTaskStore.setState({ lastReadEventId: { 101: 10 }, lastReadEventAt: { 101: 100 } })
    getTask.mockResolvedValue(taskResponse({ lastEventId: 10, lastReadEventId: 0 }))
    getEventsPage.mockResolvedValue({
      items: [commentEvent()],
      nextAfterEventId: 10,
      hasMore: false,
    })

    await useTaskStore.getState().loadTask(101)

    expect(useTaskStore.getState().lastReadEventId[101]).toBe(10)
    expect(useTaskStore.getState().lastReadEventAt[101]).toBe(100)
  })

  it('refreshTaskMetadata does not regress a newer local read watermark', async () => {
    useTaskStore.setState({ lastReadEventId: { 101: 10 }, lastReadEventAt: { 101: 100 } })
    getTask.mockResolvedValue(taskResponse({ lastEventId: 10, lastReadEventId: 0 }))

    await useTaskStore.getState().refreshTaskMetadata(101)

    expect(useTaskStore.getState().lastReadEventId[101]).toBe(10)
    expect(useTaskStore.getState().lastReadEventAt[101]).toBe(100)
  })

  it('refreshTaskLists does not regress a newer local read watermark', async () => {
    useTaskStore.setState({ lastReadEventId: { 101: 10 }, lastReadEventAt: { 101: 100 } })
    listPage
      .mockResolvedValueOnce({
        items: [taskResponse({ lastEventId: 10, lastReadEventId: 0 })],
        nextCursor: null,
        hasMore: false,
        total: 1,
      })
      .mockResolvedValueOnce({ items: [], nextCursor: null, hasMore: false, total: 0 })

    await useTaskStore.getState().refreshTaskLists()

    expect(useTaskStore.getState().lastReadEventId[101]).toBe(10)
    expect(useTaskStore.getState().lastReadEventAt[101]).toBe(100)
  })

  it('loadMoreClosedTasks does not regress a newer local read watermark', async () => {
    useTaskStore.setState({
      lastReadEventId: { 101: 10 },
      lastReadEventAt: { 101: 100 },
      closedPageCursor: 'cursor-1',
      closedHasMore: true,
      closedQueryRepoIds: null,
    })
    listPage.mockResolvedValueOnce({
      items: [taskResponse({ status: 'closed', lastEventId: 10, lastReadEventId: 0 })],
      nextCursor: null,
      hasMore: false,
      total: 1,
    })

    await useTaskStore.getState().loadMoreClosedTasks()

    expect(useTaskStore.getState().lastReadEventId[101]).toBe(10)
    expect(useTaskStore.getState().lastReadEventAt[101]).toBe(100)
  })

  it('markReadThrough updates the watermark and time in one set', async () => {
    markReadThrough.mockResolvedValue({
      taskId: 101,
      lastReadEventId: 12,
      lastReadEventAt: 120,
    })

    useTaskStore.getState().markReadThrough(101, 12)

    await vi.waitFor(() => expect(useTaskStore.getState().lastReadEventId[101]).toBe(12))
    expect(useTaskStore.getState().lastReadEventAt[101]).toBe(120)
  })
})

describe('read snapshot merges keep task metadata', () => {
  const oldTask = () =>
    fromApi(
      taskResponse({ title: 'Old', lastEventId: 10, lastReadEventId: 0, lastReadEventAt: null }),
    )

  it('refreshTaskMetadata writes the new task snapshot for an unread task', async () => {
    useTaskStore.setState({
      taskById: { 101: oldTask() },
      lastReadEventId: {},
      lastReadEventAt: {},
    })
    getTask.mockResolvedValue(
      taskResponse({ title: 'New', lastEventId: 11, lastReadEventId: 0, lastReadEventAt: null }),
    )

    await useTaskStore.getState().refreshTaskMetadata(101)

    expect(useTaskStore.getState().taskById[101]?.title).toBe('New')
  })

  it('loadTask writes the new task snapshot for an unread task', async () => {
    useTaskStore.setState({
      taskById: { 101: oldTask() },
      lastReadEventId: {},
      lastReadEventAt: {},
      lastSyncedEventId: { 101: 11 },
    })
    getTask.mockResolvedValue(
      taskResponse({ title: 'New', lastEventId: 11, lastReadEventId: 0, lastReadEventAt: null }),
    )

    await useTaskStore.getState().loadTask(101)

    expect(useTaskStore.getState().taskById[101]?.title).toBe('New')
  })

  it('refreshTaskMetadata keeps the new snapshot when the server watermark is older', async () => {
    useTaskStore.setState({
      taskById: { 101: oldTask() },
      lastReadEventId: { 101: 10 },
      lastReadEventAt: { 101: 100 },
    })
    getTask.mockResolvedValue(
      taskResponse({ title: 'New', lastEventId: 11, lastReadEventId: 0, lastReadEventAt: null }),
    )

    await useTaskStore.getState().refreshTaskMetadata(101)

    expect(useTaskStore.getState().taskById[101]?.title).toBe('New')
    expect(useTaskStore.getState().lastReadEventId[101]).toBe(10)
    expect(useTaskStore.getState().lastReadEventAt[101]).toBe(100)
  })

  it('loadTask keeps the new snapshot when the server watermark is older', async () => {
    useTaskStore.setState({
      taskById: { 101: oldTask() },
      lastReadEventId: { 101: 10 },
      lastReadEventAt: { 101: 100 },
      lastSyncedEventId: { 101: 11 },
    })
    getTask.mockResolvedValue(
      taskResponse({ title: 'New', lastEventId: 11, lastReadEventId: 0, lastReadEventAt: null }),
    )

    await useTaskStore.getState().loadTask(101)

    expect(useTaskStore.getState().taskById[101]?.title).toBe('New')
    expect(useTaskStore.getState().lastReadEventId[101]).toBe(10)
    expect(useTaskStore.getState().lastReadEventAt[101]).toBe(100)
  })
})
