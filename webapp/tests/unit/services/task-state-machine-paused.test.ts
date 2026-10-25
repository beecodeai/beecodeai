/**
 * task-state-machine — agents_updated 互斥双写测试
 *
 * 与 daemon 的 canonical applied changes 投影逻辑对齐：
 *  - pause_agent：把 agent 从 active 移到 paused
 *  - resume_agent：把 agent 从 paused 移回 active
 *  - remove_agent：按 fromStatus 删除成员
 *  - agentIds（active）与 pausedAgentIds（paused）始终互斥
 */
import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '@/lib/schemas/task-events'
import { applyEvent, createInitialTaskConfig } from '@/services/task-state-machine'

describe('task-state-machine: agents_updated 互斥双写', () => {
  const baseEvent = {
    id: 100,
    taskId: 'task-1',
    authorId: 'boss',
    authorType: 'user' as const,
    createdAt: 1700000000000,
  }

  it('createInitialTaskConfig 应含 pausedAgentIds: []', () => {
    const config = createInitialTaskConfig()
    expect(config.pausedAgentIds).toEqual([])
  })

  it('agents_updated(paused) 把 agent 从 agentIds 移到 pausedAgentIds（互斥）', () => {
    const task = {
      ...createInitialTaskConfig(),
      agentIds: ['a1', 'a2'],
      executorAgentId: 'a1',
      reviewerAgentId: 'a2',
    }
    const event: TaskEvent = {
      ...baseEvent,
      type: 'agents_updated',
      changes: [{ action: 'pause_agent', agentId: 'a1', fromStatus: 'active', toStatus: 'paused' }],
    }
    const result = applyEvent(event, task)
    expect(result.agentIds).toEqual(['a2'])
    expect(result.pausedAgentIds).toEqual(['a1'])
  })

  it('agents_updated(added) 把 agent 从 pausedAgentIds 移回 agentIds（互斥）', () => {
    const task = {
      ...createInitialTaskConfig(),
      agentIds: ['a2'],
      pausedAgentIds: ['a1'],
      executorAgentId: 'a1',
      reviewerAgentId: 'a2',
    }
    const event: TaskEvent = {
      ...baseEvent,
      id: 101,
      type: 'agents_updated',
      changes: [
        { action: 'resume_agent', agentId: 'a1', fromStatus: 'paused', toStatus: 'active' },
      ],
    }
    const result = applyEvent(event, task)
    expect(result.pausedAgentIds).toEqual([])
    expect(result.agentIds).toEqual(['a2', 'a1'])
  })

  it('暂停多个 agent 保持互斥', () => {
    const task = {
      ...createInitialTaskConfig(),
      agentIds: ['a1', 'a2', 'a3'],
      executorAgentId: 'a1',
      reviewerAgentId: 'a2',
    }
    const event: TaskEvent = {
      ...baseEvent,
      type: 'agents_updated',
      changes: [
        { action: 'pause_agent', agentId: 'a1', fromStatus: 'active', toStatus: 'paused' },
        { action: 'pause_agent', agentId: 'a3', fromStatus: 'active', toStatus: 'paused' },
      ],
    }
    const result = applyEvent(event, task)
    expect(result.agentIds).toEqual(['a2'])
    expect(result.pausedAgentIds).toEqual(['a1', 'a3'])
  })

  it('重复 pause_agent 明确暴露非法 replay', () => {
    const task = {
      ...createInitialTaskConfig(),
      pausedAgentIds: ['a1'],
      executorAgentId: 'a1',
      reviewerAgentId: 'a1',
    }
    const event: TaskEvent = {
      ...baseEvent,
      type: 'agents_updated',
      changes: [{ action: 'pause_agent', agentId: 'a1', fromStatus: 'active', toStatus: 'paused' }],
    }
    expect(() => applyEvent(event, task)).toThrow('pause_agent target is not active: a1')
  })

  it('agents_updated 更新 lastEventId 和 updatedAt', () => {
    const task = createInitialTaskConfig()
    const event: TaskEvent = {
      ...baseEvent,
      id: 42,
      type: 'agents_updated',
      changes: [
        { action: 'assign_agent', agentId: 'a1' },
        { action: 'assign_role', role: 'executor', fromAgentId: null, toAgentId: 'a1' },
        { action: 'assign_role', role: 'reviewer', fromAgentId: null, toAgentId: 'a1' },
      ],
    }
    const result = applyEvent(event, task)
    expect(result.lastEventId).toBe(42)
    expect(result.updatedAt).toBe(1700000000000)
  })

  it('agents_updated(removed) 从 active 和 paused 双清', () => {
    const task = {
      ...createInitialTaskConfig(),
      agentIds: ['a1'],
      pausedAgentIds: ['a2'],
      executorAgentId: 'a1',
      reviewerAgentId: 'a2',
    }
    const event: TaskEvent = {
      ...baseEvent,
      type: 'agents_updated',
      changes: [
        { action: 'assign_role', role: 'executor', fromAgentId: 'a1', toAgentId: null },
        { action: 'assign_role', role: 'reviewer', fromAgentId: 'a2', toAgentId: null },
        { action: 'remove_agent', agentId: 'a1', fromStatus: 'active' },
        { action: 'remove_agent', agentId: 'a2', fromStatus: 'paused' },
      ],
    }
    const result = applyEvent(event, task)
    expect(result.agentIds).toEqual([])
    expect(result.pausedAgentIds).toEqual([])
  })

  it('完整序列：分配 → 暂停 → 恢复，agent 在 active/paused 间来回切换', () => {
    const events: TaskEvent[] = [
      { ...baseEvent, id: 1, type: 'task_created' },
      {
        ...baseEvent,
        id: 2,
        type: 'agents_updated',
        changes: [
          { action: 'assign_agent', agentId: 'a1' },
          { action: 'assign_role', role: 'executor', fromAgentId: null, toAgentId: 'a1' },
          { action: 'assign_role', role: 'reviewer', fromAgentId: null, toAgentId: 'a1' },
        ],
      },
      {
        ...baseEvent,
        id: 3,
        type: 'agents_updated',
        changes: [
          { action: 'pause_agent', agentId: 'a1', fromStatus: 'active', toStatus: 'paused' },
        ],
      },
      {
        ...baseEvent,
        id: 4,
        type: 'agents_updated',
        changes: [
          { action: 'resume_agent', agentId: 'a1', fromStatus: 'paused', toStatus: 'active' },
        ],
      },
    ]
    const task = events.reduce(
      (current, event) => applyEvent(event, current),
      createInitialTaskConfig(),
    )
    expect(task.agentIds).toEqual(['a1'])
    expect(task.pausedAgentIds).toEqual([])
    expect(task.lastEventId).toBe(4)
  })

  it('完整序列：分配 → 暂停，agent 落在 paused 不在 active', () => {
    const events: TaskEvent[] = [
      { ...baseEvent, id: 1, type: 'task_created' },
      {
        ...baseEvent,
        id: 2,
        type: 'agents_updated',
        changes: [
          { action: 'assign_agent', agentId: 'a1' },
          { action: 'assign_role', role: 'executor', fromAgentId: null, toAgentId: 'a1' },
          { action: 'assign_role', role: 'reviewer', fromAgentId: null, toAgentId: 'a1' },
        ],
      },
      {
        ...baseEvent,
        id: 3,
        type: 'agents_updated',
        changes: [
          { action: 'pause_agent', agentId: 'a1', fromStatus: 'active', toStatus: 'paused' },
        ],
      },
    ]
    const task = events.reduce(
      (current, event) => applyEvent(event, current),
      createInitialTaskConfig(),
    )
    expect(task.agentIds).toEqual([])
    expect(task.pausedAgentIds).toEqual(['a1'])
  })

  it('完整序列：分配 → 移除，agent 完全消失不进 paused', () => {
    const events: TaskEvent[] = [
      { ...baseEvent, id: 1, type: 'task_created' },
      {
        ...baseEvent,
        id: 2,
        type: 'agents_updated',
        changes: [
          { action: 'assign_agent', agentId: 'a1' },
          { action: 'assign_role', role: 'executor', fromAgentId: null, toAgentId: 'a1' },
          { action: 'assign_role', role: 'reviewer', fromAgentId: null, toAgentId: 'a1' },
        ],
      },
      {
        ...baseEvent,
        id: 3,
        type: 'agents_updated',
        changes: [
          { action: 'assign_role', role: 'executor', fromAgentId: 'a1', toAgentId: null },
          { action: 'assign_role', role: 'reviewer', fromAgentId: 'a1', toAgentId: null },
          { action: 'remove_agent', agentId: 'a1', fromStatus: 'active' },
        ],
      },
    ]
    const task = events.reduce(
      (current, event) => applyEvent(event, current),
      createInitialTaskConfig(),
    )
    expect(task.agentIds).toEqual([])
    expect(task.pausedAgentIds).toEqual([])
  })
})

describe('task-state-machine: agents_updated 加固互斥（与 daemon 投影对齐）', () => {
  const baseEvent = {
    id: 100,
    taskId: 'task-1',
    authorId: 'boss',
    authorType: 'user' as const,
    createdAt: 1700000000000,
  }

  it('resume_agent 把 paused agent → 从 paused 清理并加入 active，保持互斥', () => {
    const task = {
      ...createInitialTaskConfig(),
      agentIds: ['a2'],
      pausedAgentIds: ['a1'],
      executorAgentId: 'a1',
      reviewerAgentId: 'a2',
    }
    const event: TaskEvent = {
      ...baseEvent,
      id: 101,
      type: 'agents_updated',
      changes: [
        { action: 'resume_agent', agentId: 'a1', fromStatus: 'paused', toStatus: 'active' },
      ],
    }
    const result = applyEvent(event, task)
    expect(result.agentIds).toEqual(['a2', 'a1'])
    expect(result.pausedAgentIds).toEqual([])
  })
})

describe('task-state-machine: canonical changes 完整性', () => {
  const baseEvent = {
    id: 200,
    taskId: 'task-1',
    authorId: 'boss',
    authorType: 'user' as const,
    createdAt: 1700000000000,
  }

  it('非法 pause_agent 不得删除其他成员，并明确暴露投影错误', () => {
    const task = {
      ...createInitialTaskConfig(),
      agentIds: ['alpha', 'beta'],
      executorAgentId: 'alpha',
      reviewerAgentId: 'beta',
    }
    const event: TaskEvent = {
      ...baseEvent,
      type: 'agents_updated',
      changes: [
        {
          action: 'pause_agent',
          agentId: 'missing',
          fromStatus: 'active',
          toStatus: 'paused',
        },
      ],
    }

    expect(() => applyEvent(event, task)).toThrow('pause_agent target is not active: missing')
    expect(task.agentIds).toEqual(['alpha', 'beta'])
    expect(task.pausedAgentIds).toEqual([])
    expect(task.executorAgentId).toBe('alpha')
    expect(task.reviewerAgentId).toBe('beta')
  })

  it('非法 resume_agent 不得删除其他成员，并明确暴露投影错误', () => {
    const task = {
      ...createInitialTaskConfig(),
      agentIds: ['alpha'],
      pausedAgentIds: ['beta'],
      executorAgentId: 'alpha',
      reviewerAgentId: 'beta',
    }
    const event: TaskEvent = {
      ...baseEvent,
      type: 'agents_updated',
      changes: [
        {
          action: 'resume_agent',
          agentId: 'missing',
          fromStatus: 'paused',
          toStatus: 'active',
        },
      ],
    }

    expect(() => applyEvent(event, task)).toThrow('resume_agent target is not paused: missing')
    expect(task.agentIds).toEqual(['alpha'])
    expect(task.pausedAgentIds).toEqual(['beta'])
    expect(task.executorAgentId).toBe('alpha')
    expect(task.reviewerAgentId).toBe('beta')
  })

  it('职责 change 的 from_agentId 不匹配时不得改写职责', () => {
    const task = {
      ...createInitialTaskConfig(),
      agentIds: ['alpha', 'beta'],
      executorAgentId: 'alpha',
      reviewerAgentId: 'beta',
    }
    const event: TaskEvent = {
      ...baseEvent,
      type: 'agents_updated',
      changes: [
        {
          action: 'assign_role',
          role: 'executor',
          fromAgentId: 'wrong-agent',
          toAgentId: 'beta',
        },
      ],
    }

    expect(() => applyEvent(event, task)).toThrow('assign_role fromAgentId mismatch: executor')
    expect(task.executorAgentId).toBe('alpha')
    expect(task.reviewerAgentId).toBe('beta')
  })

  it('依次投影五种 canonical action，并允许同一 Agent 兼任双职责', () => {
    let task = {
      ...createInitialTaskConfig(),
      agentIds: ['alpha', 'beta'],
      executorAgentId: 'alpha',
      reviewerAgentId: 'beta',
    }
    const changes: TaskEvent[] = [
      {
        ...baseEvent,
        id: 201,
        type: 'agents_updated',
        changes: [{ action: 'assign_agent', agentId: 'gamma' }],
      },
      {
        ...baseEvent,
        id: 202,
        type: 'agents_updated',
        changes: [
          { action: 'pause_agent', agentId: 'gamma', fromStatus: 'active', toStatus: 'paused' },
        ],
      },
      {
        ...baseEvent,
        id: 203,
        type: 'agents_updated',
        changes: [
          { action: 'resume_agent', agentId: 'gamma', fromStatus: 'paused', toStatus: 'active' },
        ],
      },
      {
        ...baseEvent,
        id: 204,
        type: 'agents_updated',
        changes: [
          {
            action: 'assign_role',
            role: 'executor',
            fromAgentId: 'alpha',
            toAgentId: 'gamma',
          },
          {
            action: 'assign_role',
            role: 'reviewer',
            fromAgentId: 'beta',
            toAgentId: 'gamma',
          },
        ],
      },
      {
        ...baseEvent,
        id: 205,
        type: 'agents_updated',
        changes: [{ action: 'remove_agent', agentId: 'alpha', fromStatus: 'active' }],
      },
    ]

    for (const event of changes) task = applyEvent(event, task)

    expect(task.agentIds).toEqual(['beta', 'gamma'])
    expect(task.pausedAgentIds).toEqual([])
    expect(task.executorAgentId).toBe('gamma')
    expect(task.reviewerAgentId).toBe('gamma')
    expect(task.lastEventId).toBe(205)
  })

  it('重复投影同一个 canonical event 不得再次执行或重复记录', () => {
    const task = {
      ...createInitialTaskConfig(),
      agentIds: ['alpha', 'beta'],
      executorAgentId: 'alpha',
      reviewerAgentId: 'beta',
      lastEventId: 199,
    }
    const event: TaskEvent = {
      ...baseEvent,
      id: 200,
      type: 'agents_updated',
      changes: [
        {
          action: 'assign_role',
          role: 'executor',
          fromAgentId: 'alpha',
          toAgentId: 'beta',
        },
      ],
    }

    const once = applyEvent(event, task)
    expect(() => applyEvent(event, once)).not.toThrow()
  })
})
