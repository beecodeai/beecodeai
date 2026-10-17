import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskEvent } from '@/lib/schemas/task-events'
import type { TaskResponse } from '@/lib/schemas/tasks-api'

const getTask = vi.fn()
const getEventsPage = vi.fn()
const repoState = { repos: [{ id: 1 }, { id: 2 }] as Array<Record<string, unknown>> }

vi.mock('@/services/repo-store', () => ({ useRepoStore: { getState: () => repoState } }))
vi.mock('@/services/agent-store', () => ({ useAgentStore: { getState: () => ({ agents: [] }) } }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ task: { get: getTask, getEventsPage } }),
}))

import { useTaskStore } from '@/services/task-store'
import { collectReferencedTaskIds, fromApi } from '@/services/task-store-types'

function taskResponse(overrides: Partial<TaskResponse> = {}): TaskResponse {
  return {
    id: 101,
    repoId: 1,
    title: 'Task',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: 12,
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    ...overrides,
  }
}

const linkedEvent: TaskEvent = {
  id: 11,
  taskId: 101,
  type: 'tasks_linked',
  authorId: 1,
  authorType: 'user',
  authorTaskId: null,
  relatedTaskId: 202,
  createdAt: 11,
}

const crossTaskComment: TaskEvent = {
  id: 12,
  taskId: 101,
  type: 'comment',
  authorId: 7,
  authorType: 'agent',
  authorTaskId: 303,
  createdAt: 12,
  content: '来自其他任务',
}

beforeEach(() => {
  getTask.mockReset()
  getEventsPage.mockReset()
  useTaskStore.setState({
    taskById: {},
    openTaskIds: [],
    closedPageIds: [],
    closedTotal: 0,
    closedQueryRepoIds: null,
    closedLoaded: false,
    eventLogs: {},
    lastSyncedEventId: {},
    lastReadEventId: {},
  })
})

afterEach(() => {
  useTaskStore.setState(useTaskStore.getInitialState(), true)
  repoState.repos = [{ id: 1 }, { id: 2 }]
})

describe('Task Store referenced task hydration', () => {
  it('hydrates referenced tasks before committing the event log', async () => {
    const eventLogAtHydration: Array<TaskEvent[] | undefined> = []
    getTask.mockImplementation(async ({ id }: { id: number }) => {
      if (id === 202) {
        eventLogAtHydration.push(useTaskStore.getState().eventLogs[101])
        return taskResponse({
          id: 202,
          repoId: 1,
          status: 'closed',
          workflowStage: 'done',
          closedAt: 3,
        })
      }
      if (id === 303) {
        eventLogAtHydration.push(useTaskStore.getState().eventLogs[101])
        return taskResponse({ id: 303, repoId: 2 })
      }
      return taskResponse({ id: 101, lastEventId: 12 })
    })
    getEventsPage.mockResolvedValue({
      items: [linkedEvent, crossTaskComment],
      nextAfterEventId: 12,
      hasMore: false,
    })

    await useTaskStore.getState().loadTask(101)

    expect(getTask.mock.calls.map(([arg]) => arg.id)).toEqual([101, 202, 303])
    // 补齐发生在事件提交之前：引用任务取回时本地还没有事件日志。
    expect(eventLogAtHydration).toEqual([undefined, undefined])
    expect(Object.keys(useTaskStore.getState().taskById).sort()).toEqual(['101', '202', '303'])
    expect(useTaskStore.getState().eventLogs[101]?.map((event) => event.id)).toEqual([11, 12])
  })

  it('hydrating a closed reference keeps the closed list index and total intact', async () => {
    getTask.mockImplementation(async ({ id }: { id: number }) =>
      id === 202
        ? taskResponse({
            id: 202,
            repoId: 1,
            status: 'closed',
            workflowStage: 'done',
            closedAt: 3,
          })
        : taskResponse({ id: 101, lastEventId: 11 }),
    )
    getEventsPage.mockResolvedValue({
      items: [linkedEvent],
      nextAfterEventId: 11,
      hasMore: false,
    })
    useTaskStore.setState({
      taskById: { 101: fromApi(taskResponse({ id: 101, lastEventId: 11 })) },
      openTaskIds: [101],
      closedPageIds: [],
      closedTotal: 5,
      closedQueryRepoIds: null,
      closedLoaded: true,
      eventLogs: {},
      lastSyncedEventId: {},
    })

    await useTaskStore.getState().loadTask(101)

    const state = useTaskStore.getState()
    expect(state.taskById[202]).toBeTruthy()
    expect(state.closedPageIds).toEqual([])
    expect(state.closedTotal).toBe(5)
    expect(state.openTaskIds).toEqual([101])
  })

  it('keeps loading the task when a referenced task cannot be fetched', async () => {
    getTask.mockImplementation(async ({ id }: { id: number }) => {
      if (id === 202) throw new Error('PermissionDenied')
      return taskResponse({ id: 101, lastEventId: 11 })
    })
    getEventsPage.mockResolvedValue({
      items: [linkedEvent],
      nextAfterEventId: 11,
      hasMore: false,
    })

    await useTaskStore.getState().loadTask(101)

    expect(useTaskStore.getState().taskById[101]).toBeTruthy()
    expect(useTaskStore.getState().taskById[202]).toBeUndefined()
    expect(useTaskStore.getState().eventLogs[101]?.map((event) => event.id)).toEqual([11])
  })

  it('does not re-fetch referenced tasks already present locally', async () => {
    getTask.mockImplementation(async ({ id }: { id: number }) => {
      if (id === 202) throw new Error('should not fetch existing task')
      return taskResponse({ id: 101, lastEventId: 11 })
    })
    getEventsPage.mockResolvedValue({
      items: [linkedEvent],
      nextAfterEventId: 11,
      hasMore: false,
    })
    useTaskStore.setState({
      taskById: {
        101: fromApi(taskResponse({ id: 101, lastEventId: 11 })),
        202: fromApi(taskResponse({ id: 202, repoId: 1, status: 'closed', closedAt: 3 })),
      },
      eventLogs: {},
      lastSyncedEventId: {},
    })

    await useTaskStore.getState().loadTask(101)

    expect(getTask.mock.calls.map(([arg]) => arg.id)).toEqual([101])
  })

  it('collects only task references that are actually displayed', () => {
    const childEvent: TaskEvent = {
      id: 13,
      taskId: 101,
      type: 'child_event',
      authorId: 7,
      authorType: 'agent',
      authorTaskId: 404,
      relatedTaskId: 999,
      workflowAction: 'request-review',
      oldStage: 'developing',
      newStage: 'reviewing',
      createdAt: 13,
      content: 'x',
    }
    const ids = collectReferencedTaskIds(
      [
        linkedEvent,
        crossTaskComment,
        {
          id: 14,
          taskId: 101,
          type: 'comment',
          authorId: 7,
          authorType: 'agent',
          authorTaskId: 101,
          createdAt: 14,
          content: 'self',
        },
        childEvent,
      ],
      101,
    )

    // child_event 的 relatedTaskId 不参与展示，只取 authorTaskId；当前任务自身不入列。
    expect(new Set(ids)).toEqual(new Set([202, 303, 404]))
    expect(ids).not.toContain(999)
    expect(ids).not.toContain(101)
  })
})
