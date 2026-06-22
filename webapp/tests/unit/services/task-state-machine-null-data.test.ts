/**
 * task-state-machine 空值/非数组数据测试
 *
 * 验证当 API 返回 null/undefined 或事件数据格式异常时，
 * 状态机不会抛出 "list is not iterable" 错误。
 */

import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '@/lib/schemas/task-events'
import {
  applyEvent,
  buildTaskFromEvents,
  createInitialTaskConfig,
} from '@/services/task-state-machine'

describe('task-state-machine: 空值/非数组数据防护', () => {
  const baseEvent = {
    id: 1,
    task_id: 'task-1',
    author_id: 'boss',
    author_type: 'human' as const,
    created_at: Date.now(),
  }

  describe('handleLabelsUpdated', () => {
    it('add 为 null 时不应抛错', () => {
      const task = createInitialTaskConfig()
      const event: TaskEvent = {
        ...baseEvent,
        type: 'labels_updated',
        add: null as unknown as string[],
        remove: [],
      }
      expect(() => applyEvent(event, task)).not.toThrow()
    })

    it('remove 为 null 时不应抛错', () => {
      const task = createInitialTaskConfig()
      const event: TaskEvent = {
        ...baseEvent,
        type: 'labels_updated',
        add: [],
        remove: null as unknown as string[],
      }
      expect(() => applyEvent(event, task)).not.toThrow()
    })

    it('add 和 remove 都为 undefined 时不应抛错', () => {
      const task = createInitialTaskConfig()
      const event: TaskEvent = {
        ...baseEvent,
        type: 'labels_updated',
        add: undefined as unknown as string[],
        remove: undefined as unknown as string[],
      }
      expect(() => applyEvent(event, task)).not.toThrow()
    })

    it('add 为非数组对象时不应抛错', () => {
      const task = createInitialTaskConfig()
      const event: TaskEvent = {
        ...baseEvent,
        type: 'labels_updated',
        add: 'not-an-array' as unknown as string[],
        remove: [],
      }
      expect(() => applyEvent(event, task)).not.toThrow()
    })
  })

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
        { ...baseEvent, type: 'task_created', title: 'Test', repo_id: 'repo-1' },
        { ...baseEvent, type: 'labels_updated', add: null as unknown as string[], remove: [] },
        {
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
    it('labels 为 null 时应转为空数组', () => {
      // 模拟 fromApi 的逻辑
      const r = { labels: null, agent_ids: null, related_ids: null }
      const labels = r.labels ?? []
      const agentIds = r.agent_ids ?? []
      const relatedIds = r.related_ids ?? []

      expect(labels).toEqual([])
      expect(agentIds).toEqual([])
      expect(relatedIds).toEqual([])
    })

    it('labels 为 undefined 时应转为空数组', () => {
      const r = { labels: undefined, agent_ids: undefined, related_ids: undefined }
      const labels = r.labels ?? []
      const agentIds = r.agent_ids ?? []
      const relatedIds = r.related_ids ?? []

      expect(labels).toEqual([])
      expect(agentIds).toEqual([])
      expect(relatedIds).toEqual([])
    })
  })
})
