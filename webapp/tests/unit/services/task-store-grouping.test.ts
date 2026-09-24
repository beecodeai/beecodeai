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
    isPinned: false,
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

  it('置顶分组按 pinnedAt 倒序', () => {
    useTaskStore.setState({
      taskById: {
        1: makeTask({ id: 1, pinnedAt: 1000, updatedAt: 1000 }),
        2: makeTask({ id: 2, pinnedAt: 3000, updatedAt: 3000 }),
        3: makeTask({ id: 3, pinnedAt: 2000, updatedAt: 2000 }),
      },
    })

    expect(
      useTaskStore
        .getState()
        .getGroupedTasks()
        .pinned.map((task) => task.id),
    ).toEqual([2, 3, 1])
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

describe('getGroupedTasks: collection 过滤', () => {
  it('置顶分组仍受当前 collection 的 repoIds 约束', () => {
    const collections = [
      { id: 10, name: '前端', repoIds: [1], order: 1, createdAt: 0, updatedAt: 0 },
    ]
    useTaskStore.setState({
      taskById: {
        1: makeTask({ id: 1, repoId: 1, pinnedAt: 2000 }),
        2: makeTask({ id: 2, repoId: 2, pinnedAt: 1000 }),
      },
    })

    const result = useTaskStore.getState().getGroupedTasks(10, undefined, collections)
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
