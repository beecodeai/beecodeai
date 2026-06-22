/**
 * task-state-machine — recurring 任务字段和 task_triggered 事件测试
 */

import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '@/lib/schemas/task-events'
import {
  applyEvent,
  buildTaskFromEvents,
  createInitialTaskConfig,
} from '@/services/task-state-machine'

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
    task_id: 'task-1',
    author_id: 'scheduler',
    author_type: 'system' as const,
    created_at: 1700000000000,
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
      created_at: 2000,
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
      labels: ['bug'],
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
    expect(result.labels).toEqual(['bug'])
    expect(result.agentIds).toEqual(['agent-1'])
    expect(result.isRecurring).toBe(true)
    expect(result.recurrenceRule).toBe('FREQ=DAILY;INTERVAL=1')
  })

  it('多次 task_triggered 应覆盖 lastTriggeredAt', () => {
    let task = createInitialTaskConfig()
    const event1: TaskEvent = { ...baseEvent, id: 1, type: 'task_triggered', created_at: 1000 }
    const event2: TaskEvent = { ...baseEvent, id: 2, type: 'task_triggered', created_at: 2000 }
    task = applyEvent(event1, task)
    task = applyEvent(event2, task)
    expect(task.lastTriggeredAt).toBe(2000)
    expect(task.lastEventId).toBe(2)
  })
})

describe('task-state-machine: buildTaskFromEvents 含 task_triggered', () => {
  const baseEvent = {
    id: 1,
    task_id: 'task-1',
    author_id: 'boss',
    author_type: 'human' as const,
    created_at: 1000,
  }

  it('完整事件序列应正确构建 recurring task 状态', () => {
    const events: TaskEvent[] = [
      { ...baseEvent, type: 'task_created', title: 'Daily Report', repo_id: 'repo-1' },
      { ...baseEvent, id: 2, type: 'task_triggered', author_type: 'system', created_at: 2000 },
      { ...baseEvent, id: 3, type: 'task_triggered', author_type: 'system', created_at: 3000 },
    ]
    const task = buildTaskFromEvents(events)
    expect(task.title).toBe('Daily Report')
    expect(task.lastTriggeredAt).toBe(3000)
    expect(task.lastEventId).toBe(3)
    expect(task.updatedAt).toBe(3000)
  })
})
