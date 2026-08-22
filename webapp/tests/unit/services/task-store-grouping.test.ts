/**
 * task-store — getGroupedTasks 分组逻辑测试
 *
 * 测试重复任务分组规则：
 * - isRecurring=true 的任务统一进 recurring 分组
 * - 执行中的重复任务（agentIds 非空）不进入 inProgress
 * - 非重复任务按 agentIds 分流 inProgress/backlog
 * - closed 任务进 closed 分组
 * - recurring 排序：标题排序（稳定）
 */

import { afterEach, describe, expect, it } from 'vitest'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { useTaskStore } from '@/services/task-store'

function makeTask(overrides: Partial<TaskConfig>): TaskConfig {
  return {
    id: 'task-1',
    num: 1,
    repoId: 'test-repo',
    title: 'Test Task',
    status: 'open',
    agentIds: [],
    pausedAgentIds: [],
    workflowStage: 'discussing',
    privilegedMode: false,
    lastEventId: null,
    parentId: null,
    relatedIds: [],
    createdAt: 1000,
    updatedAt: 1000,
    closedAt: null,
    isRecurring: false,
    recurrenceRule: null,
    dtstart: null,
    nextRunAt: null,
    lastTriggeredAt: null,
    recurringAgentIds: [],
    ...overrides,
  }
}

afterEach(() => {
  // 清理 store 状态
  useTaskStore.setState({ tasks: {} })
})

describe('getGroupedTasks: recurring 分组', () => {
  it('recurring 任务应进入 recurring 分组', () => {
    useTaskStore.setState({
      tasks: {
        'r-1': makeTask({ id: 'r-1', isRecurring: true }),
      },
    })
    const result = useTaskStore.getState().getGroupedTasks()
    expect(result.recurring).toHaveLength(1)
    expect(result.recurring[0].id).toBe('r-1')
    expect(result.inProgress).toHaveLength(0)
    expect(result.backlog).toHaveLength(0)
  })

  it('执行中的 recurring 任务（agentIds 非空）应留在 recurring 分组，不进 inProgress', () => {
    useTaskStore.setState({
      tasks: {
        'r-1': makeTask({ id: 'r-1', isRecurring: true, agentIds: ['agent-1'] }),
      },
    })
    const result = useTaskStore.getState().getGroupedTasks()
    expect(result.recurring).toHaveLength(1)
    expect(result.recurring[0].id).toBe('r-1')
    expect(result.inProgress).toHaveLength(0)
  })

  it('非 recurring 任务按 agentIds 分流', () => {
    useTaskStore.setState({
      tasks: {
        't-1': makeTask({ id: 't-1', isRecurring: false, agentIds: ['agent-1'] }),
        't-2': makeTask({ id: 't-2', isRecurring: false, agentIds: [] }),
      },
    })
    const result = useTaskStore.getState().getGroupedTasks()
    expect(result.inProgress).toHaveLength(1)
    expect(result.inProgress[0].id).toBe('t-1')
    expect(result.backlog).toHaveLength(1)
    expect(result.backlog[0].id).toBe('t-2')
  })

  it('有已停用 Agent（pausedAgentIds 非空）但无在岗 Agent 的任务 → inProgress（被认领过，不落 backlog）', () => {
    useTaskStore.setState({
      tasks: {
        'p-1': makeTask({ id: 'p-1', agentIds: [], pausedAgentIds: ['agent-1'] }),
      },
    })
    const result = useTaskStore.getState().getGroupedTasks()
    expect(result.inProgress).toHaveLength(1)
    expect(result.inProgress[0].id).toBe('p-1')
    expect(result.backlog).toHaveLength(0)
  })

  it('closed 任务进 closed 分组', () => {
    useTaskStore.setState({
      tasks: {
        'c-1': makeTask({ id: 'c-1', status: 'closed' }),
        'c-2': makeTask({ id: 'c-2', status: 'closed', isRecurring: true }),
      },
    })
    const result = useTaskStore.getState().getGroupedTasks()
    expect(result.closed).toHaveLength(2)
    expect(result.recurring).toHaveLength(0)
  })

  it('非默认 collection 的 repoIds 变更后分组更新（集合参数从外部传入）', () => {
    // 模拟还原 task-list.tsx 的调用模式：getGroupedTasks(collectionId, tasks, collections)
    const collections = [
      { id: 10, name: '前端', repoIds: ['frontend'], order: 1, createdAt: 0, updatedAt: 0 },
    ]
    useTaskStore.setState({
      tasks: {
        't-1': makeTask({ id: 't-1', repoId: 'frontend', agentIds: ['agent-1'] }),
        't-2': makeTask({ id: 't-2', repoId: 'backend', agentIds: ['agent-2'] }),
      },
    })
    // 传入集合列表：仅匹配 frontend
    const result = useTaskStore.getState().getGroupedTasks(10, undefined, collections)
    expect(result.inProgress).toHaveLength(1)
    expect(result.inProgress[0].id).toBe('t-1')
    // t-2 (backend) 不在 frontend 清单中 → 不出现
    expect(result.backlog).toHaveLength(0)
  })

  it('默认清单（collectionId=-1）不过滤，返回所有任务', () => {
    useTaskStore.setState({
      tasks: {
        't-1': makeTask({ id: 't-1', repoId: 'frontend', agentIds: ['agent-1'] }),
        't-2': makeTask({ id: 't-2', repoId: 'backend', agentIds: ['agent-2'] }),
      },
    })
    const result = useTaskStore.getState().getGroupedTasks(-1)
    expect(result.inProgress).toHaveLength(2)
  })

  it('空 tasks 返回所有空数组', () => {
    useTaskStore.setState({ tasks: {} })
    const result = useTaskStore.getState().getGroupedTasks()
    expect(result.recurring).toEqual([])
    expect(result.inProgress).toEqual([])
    expect(result.backlog).toEqual([])
    expect(result.closed).toEqual([])
  })
})

describe('getGroupedTasks: recurring 排序', () => {
  it('recurring 按标题排序（稳定，不因触发而跳动）', () => {
    useTaskStore.setState({
      tasks: {
        'r-1': makeTask({ id: 'r-1', isRecurring: true, title: 'C任务' }),
        'r-2': makeTask({ id: 'r-2', isRecurring: true, title: 'A任务' }),
        'r-3': makeTask({ id: 'r-3', isRecurring: true, title: 'B任务' }),
      },
    })
    const result = useTaskStore.getState().getGroupedTasks()
    expect(result.recurring.map((t) => t.id)).toEqual(['r-2', 'r-3', 'r-1'])
  })

  it('标题相同时排序稳定', () => {
    useTaskStore.setState({
      tasks: {
        'r-1': makeTask({ id: 'r-1', isRecurring: true, title: '同名', lastTriggeredAt: 1000 }),
        'r-2': makeTask({ id: 'r-2', isRecurring: true, title: '同名', lastTriggeredAt: null }),
        'r-3': makeTask({ id: 'r-3', isRecurring: true, title: '同名', lastTriggeredAt: 2000 }),
      },
    })
    const result = useTaskStore.getState().getGroupedTasks()
    expect(result.recurring).toHaveLength(3)
  })
})

describe('getGroupedTasks: 混合场景', () => {
  it('正确分组混合任务', () => {
    useTaskStore.setState({
      tasks: {
        'r-1': makeTask({ id: 'r-1', isRecurring: true, agentIds: [] }),
        'r-2': makeTask({ id: 'r-2', isRecurring: true, agentIds: ['agent-1'] }),
        'p-1': makeTask({ id: 'p-1', isRecurring: false, agentIds: ['agent-1'] }),
        'b-1': makeTask({ id: 'b-1', isRecurring: false, agentIds: [] }),
        'c-1': makeTask({ id: 'c-1', status: 'closed' }),
      },
    })
    const result = useTaskStore.getState().getGroupedTasks()
    expect(result.recurring.map((t) => t.id)).toEqual(expect.arrayContaining(['r-1', 'r-2']))
    expect(result.recurring).toHaveLength(2)
    expect(result.inProgress).toHaveLength(1)
    expect(result.inProgress[0].id).toBe('p-1')
    expect(result.backlog).toHaveLength(1)
    expect(result.backlog[0].id).toBe('b-1')
    expect(result.closed).toHaveLength(1)
    expect(result.closed[0].id).toBe('c-1')
  })
})
