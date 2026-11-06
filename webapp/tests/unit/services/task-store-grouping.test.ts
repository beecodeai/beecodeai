import { afterEach, describe, expect, it } from 'vitest'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { useTaskStore } from '@/services/task-store'

function makeTask(overrides: Partial<TaskConfig>): TaskConfig {
  return {
    id: 1,
    repoId: 1,
    title: 'Test Task',
    description: '',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    executorAgentId: null,
    reviewerAgentId: null,
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: null,
    parentTaskId: null,
    parentTitle: null,
    relatedIds: [],
    createdAt: 1000,
    updatedAt: 1000,
    closedAt: null,
    isRecurring: false,
    pinnedAt: null,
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

afterEach(() =>
  useTaskStore.setState({
    taskById: {},
    openTaskIds: [],
    closedPageIds: [],
    lastReadEventId: {},
    lastReadEventAt: {},
  }),
)

describe('getGroupedTasks: pinned 分组', () => {
  it('置顶优先于任务状态且不重复进入其他分组', () => {
    useTaskStore.setState({
      taskById: {
        1: makeTask({ id: 1, pinnedAt: 2000, agentIds: [1] }),
        2: makeTask({ id: 2, pinnedAt: 1000, status: 'closed', closedAt: 1000 }),
      },
    })

    const result = useTaskStore.getState().getGroupedTasks()
    expect(result.pinned.map((task) => task.id)).toEqual([1, 2])
    expect(result.inProgress).toEqual([])
    expect(result.closed).toEqual([])
  })

  it('置顶分组按已读水位排序，已关闭置顶排在其后', () => {
    useTaskStore.setState({
      lastReadEventId: { 1: 100, 2: 0, 3: 0 },
      lastReadEventAt: { 1: 1500, 2: 0, 3: 0 },
      taskById: {
        1: makeTask({ id: 1, pinnedAt: 1000, updatedAt: 1000 }),
        2: makeTask({ id: 2, pinnedAt: 3000, updatedAt: 3000 }),
        3: makeTask({
          id: 3,
          pinnedAt: 2000,
          status: 'closed',
          closedAt: 2000,
          updatedAt: 2000,
        }),
      },
    })

    expect(
      useTaskStore
        .getState()
        .getGroupedTasks()
        .pinned.map((task) => task.id),
    ).toEqual([2, 1, 3])
  })
})

describe('getGroupedTasks: recurring 回归状态分组', () => {
  it('待触发重复任务进入待办，执行中重复任务进入进行中', () => {
    useTaskStore.setState({
      taskById: {
        1: makeTask({ id: 1, isRecurring: true }),
        2: makeTask({ id: 2, isRecurring: true, agentIds: [1] }),
      },
    })

    const result = useTaskStore.getState().getGroupedTasks()
    expect(result.backlog.map((task) => task.id)).toEqual([1])
    expect(result.inProgress.map((task) => task.id)).toEqual([2])
  })

  it('未置顶关闭任务进入已关闭', () => {
    useTaskStore.setState({
      taskById: { 1: makeTask({ id: 1, status: 'closed', isRecurring: true }) },
    })
    expect(
      useTaskStore
        .getState()
        .getGroupedTasks()
        .closed.map((task) => task.id),
    ).toEqual([1])
  })
})

describe('getGroupedTasks: team 过滤', () => {
  it('置顶分组仍受当前 team 的 teamId 约束', () => {
    const teams = [
      {
        id: 10,
        name: '前端',
        description: null,
        ownerUserId: 1,
        repoCount: 1,
        openTaskCount: 1,
        createdAt: 0,
        updatedAt: 0,
      },
    ]
    useTaskStore.setState({
      taskById: {
        1: makeTask({ id: 1, repoId: 1, teamId: 10, pinnedAt: 2000 }),
        2: makeTask({ id: 2, repoId: 2, teamId: 20, pinnedAt: 1000 }),
      },
    })

    const result = useTaskStore.getState().getGroupedTasks(10, undefined, teams)
    expect(result.pinned.map((task) => task.id)).toEqual([1])
  })

  it('空任务返回所有空分组', () => {
    expect(useTaskStore.getState().getGroupedTasks()).toEqual({
      pinned: [],
      inProgress: [],
      backlog: [],
      closed: [],
    })
  })
})

describe('getGroupedTasks: 开放分组按已读水位', () => {
  it('未读任务按创建/编号；读过后排到队尾', () => {
    useTaskStore.setState({
      lastReadEventId: {},
      lastReadEventAt: {},
      taskById: {
        1: makeTask({ id: 1, updatedAt: 1000, lastEventId: 500 }),
        2: makeTask({ id: 2, updatedAt: 2000, lastEventId: 400 }),
      },
    })

    const before = useTaskStore
      .getState()
      .getGroupedTasks()
      .backlog.map((task) => task.id)
    expect(before).toEqual([1, 2])

    // 读到任务 1 的最新事件：水位推进，任务排到队尾。
    useTaskStore.setState({ lastReadEventId: { 1: 500 }, lastReadEventAt: { 1: 1500 } })
    const after = useTaskStore
      .getState()
      .getGroupedTasks()
      .backlog.map((task) => task.id)
    expect(after).toEqual([2, 1])
  })

  it('Agent 新事件和 @ 不改变位置（只改活动时间和 mention）', () => {
    useTaskStore.setState({
      lastReadEventId: { 1: 100, 2: 0 },
      lastReadEventAt: { 1: 1000 },
      taskById: {
        1: makeTask({ id: 1, createdAt: 1000, updatedAt: 1000, lastEventId: 100 }),
        2: makeTask({ id: 2, createdAt: 2000, updatedAt: 2000, lastEventId: 200 }),
      },
    })

    expect(
      useTaskStore
        .getState()
        .getGroupedTasks()
        .backlog.map((task) => task.id),
    ).toEqual([2, 1])

    // 任务 1 来了一条新 Agent 事件 / @：lastEventId/updatedAt/lastMentionEventId 变了，
    // 但 lastReadEventId 没变，位置不能动。
    useTaskStore.setState({
      taskById: {
        1: makeTask({
          id: 1,
          createdAt: 1000,
          updatedAt: 9000,
          lastEventId: 900,
          lastMentionEventId: 900,
        }),
        2: makeTask({ id: 2, createdAt: 2000, updatedAt: 2000, lastEventId: 200 }),
      },
    })
    expect(
      useTaskStore
        .getState()
        .getGroupedTasks()
        .backlog.map((task) => task.id),
    ).toEqual([2, 1])
  })

  it('相同水位按创建时间、编号兜底', () => {
    useTaskStore.setState({
      lastReadEventId: {},
      lastReadEventAt: {},
      taskById: {
        1: makeTask({ id: 1, createdAt: 1000, updatedAt: 1000 }),
        2: makeTask({ id: 2, createdAt: 1000, updatedAt: 1000 }),
      },
    })

    expect(
      useTaskStore
        .getState()
        .getGroupedTasks()
        .backlog.map((task) => task.id),
    ).toEqual([1, 2])
  })
})
