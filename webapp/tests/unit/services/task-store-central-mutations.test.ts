import { afterEach, describe, expect, it, vi } from 'vitest'

const createTask = vi.fn()
const updateTaskApi = vi.fn()
const getTask = vi.fn()
const setPinned = vi.fn()
const setWatching = vi.fn()
const getEventsPage = vi.fn()
const listTaskPage = vi.fn()
const markReadThrough = vi.fn()

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    task: {
      create: createTask,
      update: updateTaskApi,
      get: getTask,
      setPinned,
      setWatching,
      getEventsPage,
      listPage: listTaskPage,
      markReadThrough,
    },
  }),
}))

import { useSessionStore } from '@/services/session-store.js'
import { useTaskStore } from '@/services/task-store.js'

const unknown = () => Object.assign(new Error('timeout'), { code: 'OutcomeUnknown' })

const taskResponse = (id: number, repoId = 201) => ({
  id,
  repoId,
  title: String(id),
  status: 'open' as const,
  agentIds: [],
  pausedAgentIds: [],
  executorAgentId: null,
  reviewerAgentId: null,
  workflowStage: 'discussing' as const,
  privilegedMode: false,
  lastEventId: 0,
  createdAt: 1,
  updatedAt: 1,
  closedAt: null,
})

afterEach(() => {
  createTask.mockReset()
  updateTaskApi.mockReset()
  getTask.mockReset()
  setPinned.mockReset()
  setWatching.mockReset()
  getEventsPage.mockReset().mockResolvedValue({ items: [], nextAfterEventId: 0, hasMore: false })
  listTaskPage.mockReset()
  markReadThrough.mockReset()
  useTaskStore.setState({ taskById: {}, eventLogs: {}, loading: false, lastSyncedEventId: {} })
  useSessionStore.setState({
    sessionById: {},
    sessionIdsByTask: {},
    latestSessionIdByTaskAgent: {},
    messages: {},
    lastSeq: {},
    blocks: {},
    smContexts: {},
  })
})

describe('Task central mutation wiring', () => {
  it('hydrates read watermarks returned with Task list pages', async () => {
    listTaskPage
      .mockResolvedValueOnce({
        items: [{ ...taskResponse(101), lastReadEventId: 8 }],
        nextCursor: null,
        hasMore: false,
        total: 1,
      })
      .mockResolvedValueOnce({ items: [], nextCursor: null, hasMore: false, total: 0 })

    await useTaskStore.getState().refreshTaskLists()

    expect(useTaskStore.getState().lastReadEventId[101]).toBe(8)
  })

  it('never marks a closed task unread', () => {
    useTaskStore.setState({
      taskById: { 101: { ...taskResponse(101), status: 'closed', lastEventId: 10 } },
      lastReadEventId: { 101: 0 },
    })

    expect(useTaskStore.getState().isUnread(101)).toBe(false)
  })

  it('keeps a failed read mark unread and lets the next server refresh restore the watermark', async () => {
    const task = { ...taskResponse(101), lastEventId: 10 }
    useTaskStore.setState({ taskById: { 101: task }, lastReadEventId: { 101: 0 } })
    markReadThrough.mockRejectedValue(new Error('network unavailable'))

    useTaskStore.getState().markReadThrough(101, 10)
    await Promise.resolve()
    await Promise.resolve()

    expect(useTaskStore.getState().lastReadEventId[101]).toBe(0)
    expect(useTaskStore.getState().isUnread(101)).toBe(true)

    listTaskPage
      .mockResolvedValueOnce({
        items: [{ ...task, lastReadEventId: 0 }],
        nextCursor: null,
        hasMore: false,
        total: 1,
      })
      .mockResolvedValueOnce({ items: [], nextCursor: null, hasMore: false, total: 0 })
    await useTaskStore.getState().refreshTaskLists()

    expect(useTaskStore.getState().lastReadEventId[101]).toBe(0)
    expect(useTaskStore.getState().isUnread(101)).toBe(true)
  })

  it('keeps mutation responses monotonic when concurrent responses arrive out of order', async () => {
    const responses: Array<(value: { taskId: number; lastReadEventId: number }) => void> = []
    markReadThrough.mockImplementation(() => new Promise((resolve) => responses.push(resolve)))
    useTaskStore.setState({ lastReadEventId: { 101: 0 } })

    useTaskStore.getState().markReadThrough(101, 10)
    useTaskStore.getState().markReadThrough(101, 12)
    responses[1]?.({ taskId: 101, lastReadEventId: 12 })
    await Promise.resolve()
    responses[0]?.({ taskId: 101, lastReadEventId: 10 })
    await Promise.resolve()

    expect(useTaskStore.getState().lastReadEventId[101]).toBe(12)
  })

  it('patches only the user preference from the minimal pin response', async () => {
    const cached = {
      ...taskResponse(101),
      lastEventId: 7,
      description: '详情描述',
      credentialIds: [9],
      pinnedAt: null,
      watching: false,
    }
    useTaskStore.setState({ taskById: { 101: cached } })
    setPinned.mockResolvedValue({
      id: 101,
      title: '101',
      repoId: 201,
      repoName: 'repo',
      ownerUserId: null,
      pinnedAt: 123,
      watching: true,
    })

    await useTaskStore.getState().setPinned(101, true)

    expect(setPinned).toHaveBeenCalledWith({ id: 101, pinned: true })
    const stored = useTaskStore.getState().taskById[101]
    expect(stored?.pinnedAt).toBe(123)
    expect(stored?.watching).toBe(true)
    // 最小投影不能覆盖缓存里已有的详情字段。
    expect(stored?.title).toBe('101')
    expect(stored?.description).toBe('详情描述')
    expect(stored?.credentialIds).toEqual([9])
    expect(stored?.lastEventId).toBe(7)
  })

  it('patches watching from the minimal watch response', async () => {
    useTaskStore.setState({
      taskById: { 101: { ...taskResponse(101), lastEventId: 7, pinnedAt: 1, watching: false } },
    })
    setWatching.mockResolvedValue({
      id: 101,
      title: '101',
      repoId: 201,
      repoName: 'repo',
      ownerUserId: null,
      pinnedAt: 1,
      watching: true,
    })

    await useTaskStore.getState().setWatching(101, true)

    expect(setWatching).toHaveBeenCalledWith({ id: 101, watching: true })
    expect(useTaskStore.getState().taskById[101]?.watching).toBe(true)
    expect(useTaskStore.getState().taskById[101]?.pinnedAt).toBe(1)
  })

  it('creates once and reconciles the Task list without replaying an unknown outcome', async () => {
    createTask.mockRejectedValue(unknown())
    listTaskPage
      .mockResolvedValueOnce({
        items: [taskResponse(101)],
        nextCursor: null,
        hasMore: false,
        total: 1,
      })
      .mockResolvedValueOnce({ items: [], nextCursor: null, hasMore: false, total: 0 })

    await expect(
      useTaskStore.getState().addTask({ repoId: 201, title: 'created' }),
    ).rejects.toMatchObject({ code: 'OutcomeUnknown' })

    expect(createTask).toHaveBeenCalledTimes(1)
    // 首屏只拉 open 一页；closed 改为展开时按需加载。
    expect(listTaskPage).toHaveBeenCalledTimes(1)
    expect(useTaskStore.getState().taskById[101]).toBeDefined()
  })

  it('forwards repoId when updating a Task and stores the returned snapshot', async () => {
    updateTaskApi.mockResolvedValue({ ...taskResponse(101, 202), title: 'next' })

    await useTaskStore.getState().updateTask(101, { title: 'next', repoId: 202 })

    expect(updateTaskApi).toHaveBeenCalledWith(expect.objectContaining({ id: 101, repoId: 202 }))
    expect(useTaskStore.getState().taskById[101]?.repoId).toBe(202)
  })

  it('reloads the original Task after an unknown update outcome without replaying', async () => {
    updateTaskApi.mockRejectedValue(unknown())
    getTask.mockResolvedValue(taskResponse(101, 202))

    await expect(useTaskStore.getState().updateTask(101, { repoId: 202 })).rejects.toMatchObject({
      code: 'OutcomeUnknown',
    })

    expect(updateTaskApi).toHaveBeenCalledTimes(1)
    expect(getTask).toHaveBeenCalledWith({ id: 101 })
  })
})
