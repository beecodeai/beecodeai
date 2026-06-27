/**
 * task-state-machine — agents_paused 事件 + pausedAgentIds 互斥双写测试
 *
 * 与 daemon 的 applyEventToTask 投影逻辑对齐：
 *  - agents_paused(add)：把 agent 从 agentIds 移到 pausedAgentIds
 *  - agents_paused(remove)：把 agent 从 pausedAgentIds 移回 agentIds
 *  - agentIds（active）与 pausedAgentIds（paused）始终互斥
 */
import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '@/lib/schemas/task-events'
import {
  applyEvent,
  buildTaskFromEvents,
  createInitialTaskConfig,
} from '@/services/task-state-machine'

describe('task-state-machine: agents_paused 互斥双写', () => {
  const baseEvent = {
    id: 100,
    task_id: 'task-1',
    author_id: 'boss',
    author_type: 'human' as const,
    created_at: 1700000000000,
  }

  it('createInitialTaskConfig 应含 pausedAgentIds: []', () => {
    const config = createInitialTaskConfig()
    expect(config.pausedAgentIds).toEqual([])
  })

  it('agents_paused(add) 把 agent 从 agentIds 移到 pausedAgentIds（互斥）', () => {
    const task = { ...createInitialTaskConfig(), agentIds: ['a1', 'a2'] }
    const event: TaskEvent = { ...baseEvent, type: 'agents_paused', add: ['a1'], remove: [] }
    const result = applyEvent(event, task)
    expect(result.agentIds).toEqual(['a2'])
    expect(result.pausedAgentIds).toEqual(['a1'])
  })

  it('agents_paused(remove) 把 agent 从 pausedAgentIds 移回 agentIds（互斥）', () => {
    const task = { ...createInitialTaskConfig(), agentIds: ['a2'], pausedAgentIds: ['a1'] }
    const event: TaskEvent = {
      ...baseEvent,
      id: 101,
      type: 'agents_paused',
      add: [],
      remove: ['a1'],
    }
    const result = applyEvent(event, task)
    expect(result.pausedAgentIds).toEqual([])
    expect(result.agentIds).toEqual(['a2', 'a1'])
  })

  it('暂停多个 agent 保持互斥', () => {
    const task = { ...createInitialTaskConfig(), agentIds: ['a1', 'a2', 'a3'] }
    const event: TaskEvent = {
      ...baseEvent,
      type: 'agents_paused',
      add: ['a1', 'a3'],
      remove: [],
    }
    const result = applyEvent(event, task)
    expect(result.agentIds).toEqual(['a2'])
    expect(result.pausedAgentIds).toEqual(['a1', 'a3'])
  })

  it('暂停已在 paused 的 agent 幂等（不重复入列）', () => {
    const task = { ...createInitialTaskConfig(), pausedAgentIds: ['a1'] }
    const event: TaskEvent = { ...baseEvent, type: 'agents_paused', add: ['a1'], remove: [] }
    const result = applyEvent(event, task)
    expect(result.pausedAgentIds).toEqual(['a1'])
  })

  it('agents_paused 更新 lastEventId 和 updatedAt', () => {
    const task = createInitialTaskConfig()
    const event: TaskEvent = {
      ...baseEvent,
      id: 42,
      type: 'agents_paused',
      add: [],
      remove: [],
    }
    const result = applyEvent(event, task)
    expect(result.lastEventId).toBe(42)
    expect(result.updatedAt).toBe(1700000000000)
  })

  it('完整序列：分配 → 暂停 → 恢复，agent 在 active/paused 间来回切换', () => {
    const events: TaskEvent[] = [
      { ...baseEvent, id: 1, type: 'task_created', title: 'T', repo_id: 'r1' },
      { ...baseEvent, id: 2, type: 'agents_updated', add: ['a1'], remove: [] },
      { ...baseEvent, id: 3, type: 'agents_paused', add: ['a1'], remove: [] },
      { ...baseEvent, id: 4, type: 'agents_paused', add: [], remove: ['a1'] },
    ]
    const task = buildTaskFromEvents(events)
    expect(task.agentIds).toEqual(['a1'])
    expect(task.pausedAgentIds).toEqual([])
    expect(task.lastEventId).toBe(4)
  })

  it('完整序列：分配 → 暂停，agent 落在 paused 不在 active', () => {
    const events: TaskEvent[] = [
      { ...baseEvent, id: 1, type: 'task_created', title: 'T', repo_id: 'r1' },
      { ...baseEvent, id: 2, type: 'agents_updated', add: ['a1'], remove: [] },
      { ...baseEvent, id: 3, type: 'agents_paused', add: ['a1'], remove: [] },
    ]
    const task = buildTaskFromEvents(events)
    expect(task.agentIds).toEqual([])
    expect(task.pausedAgentIds).toEqual(['a1'])
  })
})

describe('task-state-machine: agents_updated 加固互斥（与 daemon 投影对齐）', () => {
  const baseEvent = {
    id: 100,
    task_id: 'task-1',
    author_id: 'boss',
    author_type: 'human' as const,
    created_at: 1700000000000,
  }

  it('agents_updated(add) 一个 paused agent → 从 paused 清理并加入 active，保持互斥', () => {
    const task = { ...createInitialTaskConfig(), agentIds: ['a2'], pausedAgentIds: ['a1'] }
    const event: TaskEvent = {
      ...baseEvent,
      id: 101,
      type: 'agents_updated',
      add: ['a1'],
      remove: [],
    }
    const result = applyEvent(event, task)
    expect(result.agentIds).toEqual(['a2', 'a1'])
    expect(result.pausedAgentIds).toEqual([])
  })
})
