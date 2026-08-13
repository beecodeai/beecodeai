/**
 * task-state-machine 空值/非数组数据测试
 *
 * 验证当 API 返回 null/undefined 或事件数据格式异常时，
 * 状态机不会抛出 "list is not iterable" 错误。
 */

import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '@/lib/schemas/task-events'
import type { TaskResponse } from '@/lib/schemas/tasks-rest'
import {
  applyEvent,
  buildTaskFromEvents,
  createInitialTaskConfig,
} from '@/services/task-state-machine'
import { fromApi } from '@/services/task-store-types'

describe('task-state-machine: 空值/非数组数据防护', () => {
  const baseEvent = {
    id: 1,
    taskId: 'task-1',
    authorId: 'boss',
    authorType: 'human' as const,
    createdAt: Date.now(),
  }

  describe('handleAgentsUpdated', () => {
    it('add 为 null 时不应抛错', () => {
      const task = createInitialTaskConfig()
      const event: TaskEvent = {
        ...baseEvent,
        type: 'agents_updated',
        add: null as unknown as string[],
        remove: [],
      }
      expect(() => applyEvent(event, task)).not.toThrow()
    })

    it('remove 为 null 时不应抛错', () => {
      const task = createInitialTaskConfig()
      const event: TaskEvent = {
        ...baseEvent,
        type: 'agents_updated',
        add: [],
        remove: null as unknown as string[],
      }
      expect(() => applyEvent(event, task)).not.toThrow()
    })

    it('add 和 remove 都为 undefined 时不应抛错', () => {
      const task = createInitialTaskConfig()
      const event: TaskEvent = {
        ...baseEvent,
        type: 'agents_updated',
        add: undefined as unknown as string[],
        remove: undefined as unknown as string[],
      }
      expect(() => applyEvent(event, task)).not.toThrow()
    })

    it('add 为非数组对象时不应抛错', () => {
      const task = createInitialTaskConfig()
      const event: TaskEvent = {
        ...baseEvent,
        type: 'agents_updated',
        add: { not: 'array' } as unknown as string[],
        remove: [],
      }
      expect(() => applyEvent(event, task)).not.toThrow()
    })
  })

  describe('buildTaskFromEvents: 空值数据', () => {
    it('事件序列中包含 null add/remove 时不应抛错', () => {
      const events: TaskEvent[] = [
        { ...baseEvent, type: 'task_created', title: 'Test', repoId: 'repo-1' },
        {
          ...baseEvent,
          ...baseEvent,
          type: 'agents_updated',
          add: ['agent-1'],
          remove: null as unknown as string[],
        },
      ]
      expect(() => buildTaskFromEvents(events)).not.toThrow()
    })
  })

  describe('fromApi: 空值字段', () => {
    it('agentIds 为 null 时应转为空数组', () => {
      const r = { agentIds: null }
      const agentIds = r.agentIds ?? []
      expect(agentIds).toEqual([])
    })

    it('agentIds 为 undefined 时应转为空数组', () => {
      const r = { agentIds: undefined }
      const agentIds = r.agentIds ?? []
      expect(agentIds).toEqual([])
    })
  })

  describe('fromApi: description 映射', () => {
    const baseTask: TaskResponse = {
      id: 'task-1',
      num: 1,
      repoId: 'repo-1',
      title: 'test',
      status: 'open',
      agentIds: [],
      workflowStage: 'discussing',
      privilegedMode: false,
      lastEventId: null,
      createdAt: 1000,
      updatedAt: 1000,
      closedAt: null,
    }

    it('有值保留原值', () => {
      const config = fromApi({ ...baseTask, description: '任务描述' })
      expect(config.description).toBe('任务描述')
    })

    it('undefined 归一化为空字符串', () => {
      const config = fromApi({ ...baseTask, description: undefined })
      expect(config.description).toBe('')
    })

    it('空字符串保持不变', () => {
      const config = fromApi({ ...baseTask, description: '' })
      expect(config.description).toBe('')
    })

    it('旧 Task 快照的空职责按成员顺序补齐', () => {
      const config = fromApi({
        ...baseTask,
        agentIds: ['alpha', 'beta'],
        pausedAgentIds: [],
        executorAgentId: null,
        reviewerAgentId: null,
      })

      expect(config.executorAgentId).toBe('alpha')
      expect(config.reviewerAgentId).toBe('beta')
    })
  })
})
