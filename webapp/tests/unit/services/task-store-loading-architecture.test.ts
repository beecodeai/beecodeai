import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskConfig } from '@/lib/schemas/task-events'
import type { TaskResponse } from '@/lib/schemas/tasks-api'

const listPage = vi.fn()
const get = vi.fn()
const getEventsPage = vi.fn()
const fetchRepo = vi.fn()

const repoState = { repos: [] as Array<{ id: number }>, fetchRepo }

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    task: { listPage, get, getEventsPage, markReadThrough: vi.fn() },
  }),
}))
vi.mock('@/services/repo-store', () => ({
  useRepoStore: { getState: () => repoState },
}))

import { useTaskStore } from '@/services/task-store'
import { DEFAULT_TEAM_ID, MINE_TEAM_ID, useTeamStore } from '@/services/team-store'

function taskResponse(overrides: Partial<TaskResponse> = {}): TaskResponse {
  return {
    id: 1,
    repoId: 1,
    teamId: 1,
    title: 'Task',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: 1,
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    ...overrides,
  }
}

function page(items: TaskResponse[], extra: Record<string, unknown> = {}) {
  return { items, nextCursor: null, hasMore: false, total: items.length, ...extra }
}

function makeTask(overrides: Partial<TaskConfig>): TaskConfig {
  return {
    id: 1,
    repoId: 1,
    title: 'Task',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: 1,
    parentTaskId: null,
    parentTitle: null,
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
    ...overrides,
  }
}

const emptyClosed = {
  closedPageIds: [] as number[],
  closedPageCursor: null as string | null,
  closedHasMore: false,
  closedTotal: 0,
  closedQueryTeamId: null as number[] | null,
  closedQueryFilter: null as 'mine' | null,
  closedLoaded: false,
  closedLoading: false,
  closedError: null as string | null,
}

beforeEach(() => {
  listPage.mockReset()
  get.mockReset()
  getEventsPage.mockReset()
  fetchRepo.mockReset().mockResolvedValue(undefined)
  repoState.repos = [{ id: 1 }, { id: 7 }]
  useTaskStore.setState({
    taskById: {},
    openTaskIds: [],
    ...emptyClosed,
    eventLogs: {},
    lastReadEventId: {},
    loading: false,
    error: null,
    errorDetail: null,
  })
  useTeamStore.setState({
    teams: [
      {
        id: MINE_TEAM_ID,
        name: '我的',
        description: null,
        ownerUserId: 1,
        repoCount: 0,
        openTaskCount: 0,
        canGovern: false,
        createdAt: 0,
        updatedAt: 0,
      },
      {
        id: DEFAULT_TEAM_ID,
        name: '全部任务',
        description: null,
        ownerUserId: 1,
        repoCount: 0,
        openTaskCount: 0,
        canGovern: false,
        createdAt: 0,
        updatedAt: 0,
      },
      {
        id: 10,
        name: '前端',
        description: null,
        ownerUserId: 1,
        repoCount: 1,
        openTaskCount: 1,
        canGovern: true,
        createdAt: 0,
        updatedAt: 0,
      },
    ],
    activeTeamId: MINE_TEAM_ID,
    loading: false,
    error: null,
  })
})

describe('open 一次批量加载', () => {
  it('pagination uses only status=open（不带 repoIds/filter），且不做逐任务 task/get', async () => {
    listPage
      .mockResolvedValueOnce(page([taskResponse({ id: 1 })], { nextCursor: 'c1', hasMore: true }))
      .mockResolvedValueOnce(page([taskResponse({ id: 2 })]))

    await useTaskStore.getState().refreshTaskLists()

    expect(listPage).toHaveBeenCalledTimes(2)
    expect(listPage).toHaveBeenNthCalledWith(1, { status: 'open', cursor: undefined })
    expect(listPage).toHaveBeenNthCalledWith(2, { status: 'open', cursor: 'c1' })
    expect(get).not.toHaveBeenCalled()
    expect([...useTaskStore.getState().openTaskIds].sort((left, right) => left - right)).toEqual([
      1, 2,
    ])
  })

  it('does not load closed during the open refresh', async () => {
    listPage.mockResolvedValueOnce(page([taskResponse({ id: 1 })]))
    await useTaskStore.getState().refreshTaskLists()
    expect(listPage).toHaveBeenCalledTimes(1)
    expect(useTaskStore.getState().closedLoaded).toBe(false)
    expect(useTaskStore.getState().closedTotal).toBe(0)
  })

  it('switching team is pure client (setActiveTeam + resetClosedTasks, no request)', () => {
    useTeamStore.getState().setActiveTeam(10)
    useTaskStore.getState().resetClosedTasks()
    expect(listPage).not.toHaveBeenCalled()
    expect(useTaskStore.getState().closedLoaded).toBe(false)
  })
})

describe('closed 独立按需', () => {
  it('loads closed for the current team scope on demand', async () => {
    listPage.mockResolvedValueOnce(
      page([taskResponse({ id: 9, repoId: 7, status: 'closed' })], { total: 3 }),
    )
    await useTaskStore.getState().loadClosedTasks({ teamId: 10 })

    expect(listPage).toHaveBeenCalledWith({ status: 'closed', teamId: 10 })
    expect(useTaskStore.getState().closedLoaded).toBe(true)
    expect(useTaskStore.getState().closedPageIds).toEqual([9])
    expect(useTaskStore.getState().closedTotal).toBe(3)
    expect(useTaskStore.getState().closedQueryTeamId).toBe(10)
  })

  it('mine team sends the server mine filter for paginated closed', async () => {
    listPage.mockResolvedValueOnce(page([]))
    await useTaskStore.getState().loadClosedTasks({ teamId: MINE_TEAM_ID })
    expect(listPage).toHaveBeenCalledWith({ status: 'closed', filter: 'mine' })
    expect(useTaskStore.getState().closedQueryFilter).toBe('mine')
  })

  it('surfaces a closed load failure instead of hiding it', async () => {
    listPage.mockRejectedValueOnce(new Error('closed unavailable'))
    await useTaskStore.getState().loadClosedTasks({ teamId: 10 })
    expect(useTaskStore.getState().closedError).toBe('closed unavailable')
    expect(useTaskStore.getState().closedLoading).toBe(false)
  })

  it('resetClosedTasks clears loaded closed state', async () => {
    listPage.mockResolvedValueOnce(page([taskResponse({ id: 9, status: 'closed' })]))
    await useTaskStore.getState().loadClosedTasks({ teamId: 10 })
    useTaskStore.getState().resetClosedTasks()
    expect(useTaskStore.getState().closedPageIds).toEqual([])
    expect(useTaskStore.getState().closedLoaded).toBe(false)
    expect(useTaskStore.getState().closedTotal).toBe(0)
  })

  it('discards an in-flight closed page that finishes after switching team', async () => {
    let resolvePage: (value: unknown) => void = () => {}
    listPage.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePage = resolve
      }),
    )
    const pending = useTaskStore.getState().loadClosedTasks({ teamId: 10 })
    // 在途时切换清单（list.tsx 会调用 resetClosedTasks）
    useTaskStore.getState().resetClosedTasks()
    resolvePage(page([taskResponse({ id: 9, repoId: 7, status: 'closed' })], { total: 1 }))
    await pending

    expect(useTaskStore.getState().closedLoaded).toBe(false)
    expect(useTaskStore.getState().closedPageIds).toEqual([])
    expect(useTaskStore.getState().closedTotal).toBe(0)
    expect(useTaskStore.getState().closedQueryTeamId).toBeNull()
  })

  it('discards an in-flight closed pagination that finishes after reset', async () => {
    useTaskStore.setState({
      closedPageIds: [8],
      closedPageCursor: 'cursor-1',
      closedHasMore: true,
      closedQueryTeamId: 10,
      closedLoaded: true,
      closedTotal: 2,
    })
    let resolvePage: (value: unknown) => void = () => {}
    listPage.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePage = resolve
      }),
    )
    const pending = useTaskStore.getState().loadMoreClosedTasks()
    useTaskStore.getState().resetClosedTasks()
    resolvePage(page([taskResponse({ id: 9, repoId: 7, status: 'closed' })], { total: 2 }))
    await pending

    expect(useTaskStore.getState().closedPageIds).toEqual([])
    expect(useTaskStore.getState().closedLoaded).toBe(false)
  })
})

describe('客户端 mine 筛选', () => {
  it('my tasks = created ∪ owner ∪ watching, excluding others', () => {
    useTaskStore.setState({
      openTaskIds: [1, 2, 3, 4],
      taskById: {
        1: makeTask({ id: 1, createdByUserId: 5 }),
        2: makeTask({ id: 2, ownerUserId: 5 }),
        3: makeTask({ id: 3, watching: true }),
        4: makeTask({ id: 4, createdByUserId: 6 }),
      },
    })

    const grouped = useTaskStore.getState().getGroupedTasks(MINE_TEAM_ID, undefined, undefined, 5)
    expect([...grouped.inProgress, ...grouped.backlog].map((task) => task.id).sort()).toEqual([
      1, 2, 3,
    ])
  })

  it('returns nothing for mine when the current user is unknown', () => {
    useTaskStore.setState({
      openTaskIds: [1],
      taskById: { 1: makeTask({ id: 1, createdByUserId: 5 }) },
    })
    const grouped = useTaskStore.getState().getGroupedTasks(MINE_TEAM_ID)
    expect(grouped.backlog).toEqual([])
    expect(grouped.inProgress).toEqual([])
  })

  it('all-tasks view is not filtered by mine', () => {
    useTaskStore.setState({
      openTaskIds: [1, 2],
      taskById: { 1: makeTask({ id: 1 }), 2: makeTask({ id: 2 }) },
    })
    const grouped = useTaskStore
      .getState()
      .getGroupedTasks(DEFAULT_TEAM_ID, undefined, undefined, 5)
    expect([...grouped.inProgress, ...grouped.backlog]).toHaveLength(2)
  })
})

describe('列表合并保留详情字段', () => {
  it('does not clobber an already-loaded description', async () => {
    useTaskStore.setState({
      taskById: { 1: makeTask({ id: 1, description: 'detail text' }) },
      openTaskIds: [1],
    })
    listPage.mockResolvedValueOnce(page([taskResponse({ id: 1 })])) // no description

    await useTaskStore.getState().refreshTaskLists()

    expect(useTaskStore.getState().taskById[1]?.description).toBe('detail text')
  })

  it('不可见团队的任务不拉 repo 元数据', async () => {
    get.mockResolvedValueOnce(taskResponse({ id: 1, repoId: 99, teamId: 999 }))

    await useTaskStore.getState().refreshTaskMetadata(1)

    expect(fetchRepo).not.toHaveBeenCalled()
  })

  it('可见团队且本地无仓库时拉一次 repo 元数据', async () => {
    get.mockResolvedValueOnce(taskResponse({ id: 1, repoId: 99, teamId: 10 }))

    await useTaskStore.getState().refreshTaskMetadata(1)

    expect(fetchRepo).toHaveBeenCalledTimes(1)
    expect(fetchRepo).toHaveBeenCalledWith(99, undefined)
  })

  it('keeps an explicit empty description returned by the detail endpoint', async () => {
    useTaskStore.setState({
      taskById: { 1: makeTask({ id: 1, description: 'old' }) },
      openTaskIds: [1],
    })
    get.mockResolvedValueOnce(taskResponse({ id: 1, description: '' }))

    await useTaskStore.getState().refreshTaskMetadata(1)

    expect(useTaskStore.getState().taskById[1]?.description).toBe('')
  })
})
