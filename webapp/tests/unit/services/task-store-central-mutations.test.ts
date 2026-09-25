import { afterEach, describe, expect, it, vi } from 'vitest'

const createTask = vi.fn()
const changeRepo = vi.fn()
const getTask = vi.fn()
const setPinned = vi.fn()
const getEventsPage = vi.fn()
const listTaskPage = vi.fn()
const markReadThrough = vi.fn()

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    task: {
      create: createTask,
      changeRepo,
      get: getTask,
      setPinned,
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
  changeRepo.mockReset()
  getTask.mockReset()
  setPinned.mockReset()
  getEventsPage.mockReset().mockResolvedValue({ items: [], nextAfterEventId: 0, hasMore: false })
  listTaskPage.mockReset()
  markReadThrough.mockReset()
  useTaskStore.setState({ taskById: {}, eventLogs: {}, loading: false })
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

  it('stores the pinned Task snapshot returned by the central mutation', async () => {
    setPinned.mockResolvedValue({ ...taskResponse(101), isPinned: true })

    await useTaskStore.getState().setPinned(101, true)

    expect(setPinned).toHaveBeenCalledWith({ id: 101, pinned: true })
    expect(useTaskStore.getState().taskById[101]?.isPinned).toBe(true)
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

  it('returns resetRequired without changing the current Task snapshot', async () => {
    const current = taskResponse(101)
    useTaskStore.setState({ taskById: { 101: current } })
    changeRepo.mockResolvedValue({ task: current, resetRequired: true })

    await expect(useTaskStore.getState().changeRepo(101, 202)).resolves.toMatchObject({
      resetRequired: true,
    })
    expect(changeRepo).toHaveBeenCalledWith({
      id: 101,
      repoId: 202,
    })
    expect(useTaskStore.getState().taskById[101]?.repoId).toBe(201)
  })

  it('sends confirmReset, stores the changed Repo, and keeps abandoned Session caches', async () => {
    const changed = taskResponse(101, 202)
    changeRepo.mockResolvedValue({ task: changed, resetRequired: false })
    useSessionStore.setState({
      sessionById: {
        301: { id: 301, taskId: 101, agentId: 1, createdAt: 1, updatedAt: 1 } as never,
      },
      sessionIdsByTask: { 101: [301] },
      messages: { 301: [{ type: 'message' }] },
      lastSeq: { 301: 3 },
      blocks: { 301: [] },
      smContexts: { 301: {} as never },
    })

    await expect(useTaskStore.getState().changeRepo(101, 202, true)).resolves.toMatchObject({
      resetRequired: false,
    })
    expect(changeRepo).toHaveBeenCalledWith({
      id: 101,
      repoId: 202,
      confirmReset: true,
    })
    expect(useTaskStore.getState().taskById[101]?.repoId).toBe(202)
    expect(useSessionStore.getState().sessionIdsByTask[101]).toEqual([301])
    expect(useSessionStore.getState().messages[301]).toEqual([{ type: 'message' }])
    expect(useSessionStore.getState().lastSeq[301]).toBe(3)
    expect(useSessionStore.getState().blocks[301]).toEqual([])
    expect(useSessionStore.getState().smContexts[301]).toEqual({})
  })

  it('reloads the original Task after an unknown change outcome without replaying', async () => {
    changeRepo.mockRejectedValue(unknown())
    getTask.mockResolvedValue(taskResponse(101))

    await expect(useTaskStore.getState().changeRepo(101, 202)).rejects.toMatchObject({
      code: 'OutcomeUnknown',
    })

    expect(changeRepo).toHaveBeenCalledTimes(1)
    expect(getTask).toHaveBeenCalledWith({ id: 101 })
  })
})
