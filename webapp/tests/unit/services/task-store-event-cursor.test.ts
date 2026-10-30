import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskEvent } from '@/lib/schemas/task-events'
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
  getClient: () => ({ task: { get: getTask, getEventsPage, listPage, markReadThrough } }),
}))

import { buildTaskDisplayItems } from '@/pages/tasks/task-display-items'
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
    lastEventId: 14,
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    ...overrides,
  }
}

const SERVER_EVENTS: TaskEvent[] = [
  {
    id: 11,
    taskId: 101,
    type: 'comment',
    authorId: 1,
    authorType: 'agent',
    authorTaskId: 101,
    createdAt: 11,
    content: 'prefix',
  },
  {
    id: 12,
    taskId: 101,
    type: 'comment',
    authorId: 1,
    authorType: 'agent',
    authorTaskId: 101,
    createdAt: 12,
    content: 'interleaved agent comment',
  },
  {
    id: 13,
    taskId: 101,
    type: 'comment',
    authorId: null,
    authorType: 'user',
    authorTaskId: null,
    createdAt: 13,
    content: 'boss',
  },
  {
    id: 14,
    taskId: 101,
    type: 'reaction',
    authorId: 2,
    authorType: 'agent',
    authorTaskId: 101,
    createdAt: 14,
    content: '👍',
    reactionToEventId: 12,
  },
]

beforeEach(() => {
  repoState.repos = [{ id: 201, repoType: 'git', computerId: null }]
  agentState.agents = [
    { id: 1, computerId: 'a' },
    { id: 2, computerId: 'b' },
  ]
})

afterEach(() => {
  getTask.mockReset()
  getEventsPage.mockReset()
  listPage.mockReset()
  markReadThrough.mockReset()
  useTaskStore.setState({ taskById: {}, eventLogs: {}, lastReadEventId: {}, lastSyncedEventId: {} })
  repoState.repos = []
  agentState.agents = []
})

describe('Task Event sync watermark', () => {
  it('does not let a locally applied own comment jump the fetch cursor past an interleaved agent comment', async () => {
    useTaskStore.setState({
      taskById: { 101: fromApi(taskResponse({ description: 'desc' })) },
      eventLogs: { 101: [SERVER_EVENTS[0]!] },
      lastSyncedEventId: { 101: 11 },
    })
    // 负责人自己的评论（13）在销冠评论（12）之后本地插入，不应把增量游标顶到 13
    useTaskStore.getState().applyEvent(SERVER_EVENTS[2]!)
    getTask.mockResolvedValue(taskResponse({ lastEventId: 14 }))
    getEventsPage.mockImplementation(async ({ afterEventId }: { afterEventId: number }) => {
      const items = SERVER_EVENTS.filter((event) => event.id > afterEventId && event.id <= 14)
      return { items, nextAfterEventId: items.at(-1)?.id ?? afterEventId, hasMore: false }
    })

    await useTaskStore.getState().loadTask(101)

    expect(getEventsPage).toHaveBeenCalledWith({
      taskId: 101,
      afterEventId: 11,
      throughEventId: 14,
    })
    expect(useTaskStore.getState().eventLogs[101]?.map((event) => event.id)).toEqual([
      11, 12, 13, 14,
    ])
    const events = useTaskStore.getState().eventLogs[101] ?? []
    const items = buildTaskDisplayItems(events)
    expect(items.some((item) => item.type === 'reaction')).toBe(false)
    expect(items.find((item) => item.id === 12)?.reactions).toEqual([
      { content: '👍', agentIds: [2] },
    ])
  })

  it('refreshes a stale task_created description on load', async () => {
    const created: TaskEvent = {
      id: 10,
      taskId: 101,
      type: 'task_created',
      authorId: null,
      authorType: 'user',
      authorTaskId: null,
      createdAt: 10,
      content: 'v1',
    }
    useTaskStore.setState({
      taskById: { 101: fromApi(taskResponse({ description: 'v2', lastEventId: 10 })) },
      eventLogs: { 101: [created] },
      lastSyncedEventId: { 101: 10 },
    })
    getTask.mockResolvedValue(taskResponse({ description: 'v2', lastEventId: 10 }))
    getEventsPage.mockImplementation(
      async ({
        afterEventId,
        throughEventId,
      }: {
        afterEventId: number
        throughEventId?: number
      }) => {
        const items =
          afterEventId === 9 && throughEventId === 10 ? [{ ...created, content: 'v2' }] : []
        return { items, nextAfterEventId: items.at(-1)?.id ?? afterEventId, hasMore: false }
      },
    )

    await useTaskStore.getState().loadTask(101)

    expect(getEventsPage).toHaveBeenCalledWith({
      taskId: 101,
      afterEventId: 9,
      throughEventId: 10,
    })
    const events = useTaskStore.getState().eventLogs[101] ?? []
    expect(events.find((event) => event.type === 'task_created')).toMatchObject({ content: 'v2' })
  })

  it('derives reviewed when an accept arrives through incremental loadTask', async () => {
    useTaskStore.setState({
      taskById: { 101: fromApi(taskResponse({ lastEventId: 11 })) },
      eventLogs: { 101: [SERVER_EVENTS[0]!] },
      lastSyncedEventId: { 101: 11 },
    })
    const accept: TaskEvent = {
      id: 15,
      taskId: 101,
      type: 'reaction',
      authorId: 2,
      authorType: 'agent',
      authorTaskId: 101,
      createdAt: 15,
      content: '',
      reactionToEventId: 11,
      workflowAction: 'accept',
    }
    getTask.mockResolvedValue(taskResponse({ lastEventId: 15 }))
    getEventsPage.mockImplementation(async ({ afterEventId }: { afterEventId: number }) => {
      const items = accept.id > afterEventId && accept.id <= 15 ? [accept] : []
      return { items, nextAfterEventId: items.at(-1)?.id ?? afterEventId, hasMore: false }
    })

    await useTaskStore.getState().loadTask(101)

    const events = useTaskStore.getState().eventLogs[101] ?? []
    const items = buildTaskDisplayItems(events)
    expect(items.find((item) => item.id === 11)).toMatchObject({ reviewed: true })
  })
})
