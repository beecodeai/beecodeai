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

  it('置顶统一按已读水位排序，不区分任务状态', () => {
    useTaskStore.setState({
      lastReadEventId: { 1: 100, 2: 0, 3: 0 },
      lastReadEventAt: { 1: 1500, 2: 0, 3: 0 },
      taskById: {
        1: makeTask({ id: 1, pinnedAt: 1000, agentIds: [1], createdAt: 3000, updatedAt: 9000 }),
        2: makeTask({ id: 2, pinnedAt: 3000, createdAt: 1000, updatedAt: 1000 }),
        3: makeTask({
          id: 3,
          pinnedAt: 2000,
          status: 'closed',
          closedAt: 2000,
          createdAt: 2000,
          updatedAt: 2000,
        }),
      },
    })

    // 水位 0 的两条按创建时间排（2 早于 3），水位 100 的 1 排最后；
    // 已关闭的 3 不再因为状态被强制排到最后。
    expect(
      useTaskStore
        .getState()
        .getGroupedTasks()
        .pinned.map((task) => task.id),
    ).toEqual([2, 3, 1])
  })

  it('置顶组里未读 @ 排最前，已关闭任务的 @ 不生效', () => {
    useTaskStore.setState({
      lastReadEventId: { 1: 800, 2: 100, 3: 0 },
      lastReadEventAt: { 1: 8100, 2: 1100, 3: 0 },
      taskById: {
        1: makeTask({
          id: 1,
          pinnedAt: 2000,
          createdAt: 3000,
          lastEventId: 900,
          lastMentionEventId: 900,
        }),
        2: makeTask({ id: 2, pinnedAt: 1000, createdAt: 1000, lastEventId: 500 }),
        3: makeTask({
          id: 3,
          pinnedAt: 3000,
          status: 'closed',
          closedAt: 5000,
          createdAt: 2000,
          lastEventId: 900,
          lastMentionEventId: 900,
        }),
      },
    })

    // 1 有未读 @ 排最前；3 已关闭（@ 不生效）、水位 0 排第二；2 水位 100 排最后。
    expect(
      useTaskStore
        .getState()
        .getGroupedTasks()
        .pinned.map((task) => task.id),
    ).toEqual([1, 3, 2])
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

const inProgressIds = () =>
  useTaskStore
    .getState()
    .getGroupedTasks()
    .inProgress.map((task) => task.id)
const backlogIds = () =>
  useTaskStore
    .getState()
    .getGroupedTasks()
    .backlog.map((task) => task.id)

describe('getGroupedTasks: 进行中按已读水位', () => {
  it('未读按创建/编号；读过后排到队尾', () => {
    useTaskStore.setState({
      lastReadEventId: {},
      lastReadEventAt: {},
      taskById: {
        1: makeTask({ id: 1, agentIds: [1], updatedAt: 1000, lastEventId: 500 }),
        2: makeTask({ id: 2, agentIds: [1], updatedAt: 2000, lastEventId: 400 }),
      },
    })

    expect(inProgressIds()).toEqual([1, 2])

    // 读到任务 1 的最新事件：水位推进，任务排到队尾。
    useTaskStore.setState({ lastReadEventId: { 1: 500 }, lastReadEventAt: { 1: 1500 } })
    expect(inProgressIds()).toEqual([2, 1])
  })

  it('Agent 新事件不改变位置（只改活动时间）', () => {
    useTaskStore.setState({
      lastReadEventId: { 1: 100, 2: 0 },
      lastReadEventAt: { 1: 1000 },
      taskById: {
        1: makeTask({ id: 1, agentIds: [1], createdAt: 1000, updatedAt: 1000, lastEventId: 100 }),
        2: makeTask({ id: 2, agentIds: [1], createdAt: 2000, updatedAt: 2000, lastEventId: 200 }),
      },
    })

    expect(inProgressIds()).toEqual([2, 1])

    // 任务 1 来了一条新 Agent 事件：lastEventId / updatedAt 变了，但已读水位没变，
    // 也没有越过已读水位的 @，位置不能动。
    useTaskStore.setState({
      taskById: {
        1: makeTask({
          id: 1,
          agentIds: [1],
          createdAt: 1000,
          updatedAt: 9000,
          lastEventId: 900,
          lastMentionEventId: 50,
        }),
        2: makeTask({ id: 2, agentIds: [1], createdAt: 2000, updatedAt: 2000, lastEventId: 200 }),
      },
    })
    expect(inProgressIds()).toEqual([2, 1])
  })

  it('未读 @ 排最前，即使已读水位比普通任务更靠后', () => {
    useTaskStore.setState({
      lastReadEventId: { 1: 800, 2: 100 },
      lastReadEventAt: { 1: 8100, 2: 1100 },
      taskById: {
        1: makeTask({
          id: 1,
          agentIds: [1],
          createdAt: 3000,
          updatedAt: 9000,
          lastEventId: 900,
          lastMentionEventId: 900,
        }),
        2: makeTask({ id: 2, agentIds: [1], createdAt: 1000, updatedAt: 2000, lastEventId: 500 }),
      },
    })

    // 只看已读水位是 [2, 1]；任务 1 有未读 @，所以排到最前。
    expect(inProgressIds()).toEqual([1, 2])

    // 读掉 @：水位推进到 900，@ 消失，落回队尾。
    useTaskStore.setState({
      lastReadEventId: { 1: 900, 2: 100 },
      lastReadEventAt: { 1: 9100, 2: 1100 },
    })
    expect(inProgressIds()).toEqual([2, 1])
  })

  it('多个未读 @ 之间按已读水位排（读过的往后退）', () => {
    useTaskStore.setState({
      lastReadEventId: { 1: 500, 2: 200 },
      lastReadEventAt: { 1: 5000, 2: 2000 },
      taskById: {
        1: makeTask({ id: 1, agentIds: [1], lastEventId: 900, lastMentionEventId: 900 }),
        2: makeTask({ id: 2, agentIds: [1], lastEventId: 800, lastMentionEventId: 800 }),
      },
    })

    expect(inProgressIds()).toEqual([2, 1])
  })
})

describe('getGroupedTasks: 待办按最后活动时间', () => {
  it('最后活动时间倒序，新建的在最前', () => {
    useTaskStore.setState({
      lastReadEventId: {},
      lastReadEventAt: {},
      taskById: {
        1: makeTask({ id: 1, createdAt: 1000, updatedAt: 1000 }),
        2: makeTask({ id: 2, createdAt: 2000, updatedAt: 2000 }),
        3: makeTask({ id: 3, createdAt: 3000, updatedAt: 3000 }),
      },
    })

    expect(backlogIds()).toEqual([3, 2, 1])
  })

  it('读过 / 未读不影响位置（点开不会让它沉底或上浮）', () => {
    useTaskStore.setState({
      lastReadEventId: { 1: 900 },
      lastReadEventAt: { 1: 9500 },
      taskById: {
        1: makeTask({ id: 1, createdAt: 1000, updatedAt: 1000, lastEventId: 900 }),
        2: makeTask({ id: 2, createdAt: 2000, updatedAt: 2000, lastEventId: 200 }),
      },
    })

    expect(backlogIds()).toEqual([2, 1])
  })

  it('老任务被补充过内容会靠前（按最后活动，不按创建时间）', () => {
    useTaskStore.setState({
      lastReadEventId: {},
      lastReadEventAt: {},
      taskById: {
        1: makeTask({ id: 1, createdAt: 1000, updatedAt: 9000 }),
        2: makeTask({ id: 2, createdAt: 5000, updatedAt: 5000 }),
      },
    })

    expect(backlogIds()).toEqual([1, 2])
  })

  it('待办里的未读 @ 不影响位置（仍按最后活动时间）', () => {
    useTaskStore.setState({
      lastReadEventId: {},
      lastReadEventAt: {},
      taskById: {
        1: makeTask({
          id: 1,
          createdAt: 1000,
          updatedAt: 1000,
          lastEventId: 900,
          lastMentionEventId: 900,
        }),
        2: makeTask({ id: 2, createdAt: 2000, updatedAt: 2000, lastEventId: 200 }),
      },
    })

    expect(backlogIds()).toEqual([2, 1])
  })

  it('相同最后活动时间按编号倒序兜底', () => {
    useTaskStore.setState({
      lastReadEventId: {},
      lastReadEventAt: {},
      taskById: {
        1: makeTask({ id: 1, createdAt: 1000, updatedAt: 1000 }),
        2: makeTask({ id: 2, createdAt: 1000, updatedAt: 1000 }),
      },
    })

    expect(backlogIds()).toEqual([2, 1])
  })
})
