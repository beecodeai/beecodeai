/**
 * task-state-machine — recurring 任务字段和 task_triggered 事件测试
 */

import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '@/lib/schemas/task-events'
import { applyEvent, createInitialTaskConfig } from '@/services/task-state-machine'

describe('task-state-machine: recurring 字段默认值', () => {
  it('createInitialTaskConfig 应包含所有 recurring 字段默认值', () => {
    const config = createInitialTaskConfig()
    expect(config.isRecurring).toBe(false)
    expect(config.recurrenceRule).toBeNull()
    expect(config.dtstart).toBeNull()
    expect(config.nextRunAt).toBeNull()
    expect(config.lastTriggeredAt).toBeNull()
    expect(config.recurringAgentIds).toEqual([])
  })
})

describe('task-state-machine: task_triggered 事件', () => {
  const baseEvent = {
    id: 100,
    taskId: 'task-1',
    authorId: null,
    authorType: 'system' as const,
    createdAt: 1700000000000,
  }

  it('task_triggered 应更新 lastTriggeredAt', () => {
    const task = createInitialTaskConfig()
    const event: TaskEvent = {
      ...baseEvent,
      type: 'task_triggered',
    }
    const result = applyEvent(event, task)
    expect(result.lastTriggeredAt).toBe(1700000000000)
  })

  it('task_triggered 应更新 updatedAt', () => {
    const task = { ...createInitialTaskConfig(), updatedAt: 1000 }
    const event: TaskEvent = {
      ...baseEvent,
      type: 'task_triggered',
      createdAt: 2000,
    }
    const result = applyEvent(event, task)
    expect(result.updatedAt).toBe(2000)
  })

  it('task_triggered 应更新 lastEventId', () => {
    const task = createInitialTaskConfig()
    const event: TaskEvent = {
      ...baseEvent,
      id: 42,
      type: 'task_triggered',
    }
    const result = applyEvent(event, task)
    expect(result.lastEventId).toBe(42)
  })

  it('task_triggered 不应修改其他字段', () => {
    const task = {
      ...createInitialTaskConfig(),
      id: 'task-1',
      title: 'My Task',
      agentIds: ['agent-1'],
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY;INTERVAL=1',
    }
    const event: TaskEvent = {
      ...baseEvent,
      type: 'task_triggered',
    }
    const result = applyEvent(event, task)
    expect(result.id).toBe('task-1')
    expect(result.title).toBe('My Task')
    expect(result.agentIds).toEqual(['agent-1'])
    expect(result.isRecurring).toBe(true)
    expect(result.recurrenceRule).toBe('FREQ=DAILY;INTERVAL=1')
  })

  it('多次 task_triggered 应覆盖 lastTriggeredAt', () => {
    let task = createInitialTaskConfig()
    const event1: TaskEvent = { ...baseEvent, id: 1, type: 'task_triggered', createdAt: 1000 }
    const event2: TaskEvent = { ...baseEvent, id: 2, type: 'task_triggered', createdAt: 2000 }
    task = applyEvent(event1, task)
    task = applyEvent(event2, task)
    expect(task.lastTriggeredAt).toBe(2000)
    expect(task.lastEventId).toBe(2)
  })
})

describe('task-state-machine: task_closed 事件', () => {
  it('task_closed 应清空本用户置顶状态、保留关注', () => {
    const task = {
      ...createInitialTaskConfig(),
      pinnedAt: 123,
      watching: true,
      autoFollowUpEnabled: true,
    }
    const result = applyEvent(
      {
        id: 200,
        taskId: 'task-1',
        authorId: null,
        authorType: 'system',
        createdAt: 1700000000000,
        type: 'task_closed',
      },
      task,
    )
    expect(result.status).toBe('closed')
    expect(result.pinnedAt).toBeNull()
    expect(result.watching).toBe(true)
    expect(result.autoFollowUpEnabled).toBe(false)
  })
})

describe('task-state-machine: task_reopened 事件', () => {
  const reopenEvent = {
    id: 300,
    taskId: 'task-1',
    authorId: null,
    authorType: 'user' as const,
    createdAt: 1700000000000,
    type: 'task_reopened' as const,
  }

  it('done 任务重开后回到 discussing', () => {
    const task = {
      ...createInitialTaskConfig(),
      status: 'closed' as const,
      workflowStage: 'done' as const,
    }
    const result = applyEvent(reopenEvent, task)
    expect(result).toMatchObject({
      status: 'open',
      workflowStage: 'discussing',
      closedAt: null,
      lastEventId: 300,
    })
  })

  it('非 done 任务重开保留原阶段', () => {
    const task = {
      ...createInitialTaskConfig(),
      status: 'closed' as const,
      workflowStage: 'developing' as const,
    }
    expect(applyEvent(reopenEvent, task).workflowStage).toBe('developing')
  })
})

describe('task-state-machine: workflow_action 事件', () => {
  it('更新 Workflow 阶段和 done 生命周期状态', () => {
    const task = {
      ...createInitialTaskConfig(),
      status: 'closed' as const,
      workflowStage: 'acceptance' as const,
      autoFollowUpEnabled: true,
    }
    const result = applyEvent(
      {
        id: 9,
        taskId: 'task-1',
        type: 'workflow_action',
        workflowAction: 'accept',
        authorId: 'boss',
        authorType: 'user',
        createdAt: 2000,
        oldStage: 'acceptance',
        newStage: 'done',
        content: '验收结论',
      },
      task,
    )

    expect(result).toMatchObject({
      workflowStage: 'done',
      status: 'closed',
      privilegedMode: false,
      autoFollowUpEnabled: false,
      lastEventId: 9,
    })
  })
})

describe('task-state-machine: task_triggered 事件', () => {
  const baseEvent = {
    id: 1,
    taskId: 'task-1',
    authorId: 'boss',
    authorType: 'user' as const,
    createdAt: 1000,
  }

  it('完整事件序列应正确构建 recurring task 状态', () => {
    const events: TaskEvent[] = [
      { ...baseEvent, type: 'task_created' },
      { ...baseEvent, id: 2, type: 'task_triggered', authorType: 'system', createdAt: 2000 },
      { ...baseEvent, id: 3, type: 'task_triggered', authorType: 'system', createdAt: 3000 },
    ]
    const task = events.reduce(
      (current, event) => applyEvent(event, current),
      createInitialTaskConfig(),
    )
    expect(task.id).toBe('task-1')
    expect(task.title).toBe('')
    expect(task.lastTriggeredAt).toBe(3000)
    expect(task.lastEventId).toBe(3)
    expect(task.updatedAt).toBe(3000)
  })
})
