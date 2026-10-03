import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import {
  classifyReplyBarrier,
  formatHeldReply,
  selectReplyBarrierEvents,
} from '../../src/session-manager/reply-barrier'

const SELF = 80
const PEER = 75

function comment(id: number, overrides: Partial<TaskEvent> = {}): TaskEvent {
  return {
    id,
    taskId: 43764,
    type: 'comment',
    authorId: PEER,
    authorType: 'agent',
    authorTaskId: 43764,
    createdAt: id,
    content: `c${id}`,
    ...overrides,
  } as TaskEvent
}

function workflowAction(id: number, overrides: Partial<TaskEvent> = {}): TaskEvent {
  return {
    id,
    taskId: 43764,
    type: 'workflow_action',
    authorId: PEER,
    authorType: 'agent',
    authorTaskId: 43764,
    createdAt: id,
    workflowAction: 'request-review',
    oldStage: 'developing',
    newStage: 'reviewing',
    content: `w${id}`,
    ...overrides,
  } as TaskEvent
}

function reaction(id: number, overrides: Partial<TaskEvent> = {}): TaskEvent {
  return {
    id,
    taskId: 43764,
    type: 'reaction',
    authorId: PEER,
    authorType: 'agent',
    authorTaskId: 43764,
    createdAt: id,
    content: '👍',
    reactionToEventId: 1,
    ...overrides,
  } as TaskEvent
}

function control(id: number, type: 'task_closed' | 'task_reopened'): TaskEvent {
  return {
    id,
    taskId: 43764,
    type,
    authorId: null,
    authorType: 'system',
    authorTaskId: null,
    createdAt: id,
  } as TaskEvent
}

describe('selectReplyBarrierEvents', () => {
  it('排除自己发的事件（任意 source），只保留他人的', () => {
    const self = comment(1, { authorId: SELF })
    const peer = comment(2)
    const { visible, gating } = selectReplyBarrierEvents([self, peer], SELF)
    expect(visible.map((e) => e.id)).toEqual([2])
    expect(gating.map((e) => e.id)).toEqual([2])
  })

  it('排除 task_closed / task_reopened', () => {
    const { visible } = selectReplyBarrierEvents(
      [comment(1), control(2, 'task_closed'), control(3, 'task_reopened')],
      SELF,
    )
    expect(visible.map((e) => e.id)).toEqual([1])
  })

  it('reaction 不触发拦截，但属于 visible', () => {
    const { visible, gating } = selectReplyBarrierEvents([reaction(1)], SELF)
    expect(visible.map((e) => e.id)).toEqual([1])
    expect(gating).toEqual([])
  })

  it('workflow_action 触发拦截', () => {
    const { gating } = selectReplyBarrierEvents([workflowAction(1)], SELF)
    expect(gating.map((e) => e.id)).toEqual([1])
  })
})

describe('classifyReplyBarrier', () => {
  it('无 gating 事件时不拦', () => {
    const selection = selectReplyBarrierEvents([reaction(5)], SELF)
    const result = classifyReplyBarrier({
      selection,
      afterEventId: 4,
      durableConsumedEventId: 4,
      runtimeSupportsSteer: false,
    })
    expect(result).toEqual({ held: false, throughEventId: 4, pending: [], injectedCount: 0 })
  })

  it('queue 型返回未消费的 visible 作为 pending，throughEventId 取 visible 最大 id', () => {
    const events = [comment(2), reaction(3), comment(4)]
    const selection = selectReplyBarrierEvents(events, SELF)
    const result = classifyReplyBarrier({
      selection,
      afterEventId: 1,
      durableConsumedEventId: 2,
      runtimeSupportsSteer: false,
    })
    expect(result.held).toBe(true)
    expect(result.throughEventId).toBe(4)
    expect(result.pending.map((e) => e.id)).toEqual([3, 4])
    expect(result.injectedCount).toBe(1)
  })

  it('steer 型不返回正文，只保留提示计数', () => {
    const selection = selectReplyBarrierEvents([comment(2)], SELF)
    const result = classifyReplyBarrier({
      selection,
      afterEventId: 1,
      durableConsumedEventId: 2,
      runtimeSupportsSteer: true,
    })
    expect(result).toEqual({ held: true, throughEventId: 2, pending: [], injectedCount: 1 })
  })
})

describe('formatHeldReply', () => {
  it('先物化 delivery context 再 formatBatch，正文包含新 credential 的 context 节点', async () => {
    const context = {
      agentNames: new Map<number, string>(),
      credentials: new Map<number, string>(),
      referencedRepos: new Map<number, string>(),
      repoCredentials: new Map<number, readonly number[]>(),
    }
    const order: string[] = []
    const mentionComment = {
      ...comment(2),
      content: '[c](mention://credential/14)',
    } as TaskEvent
    const text = await formatHeldReply({
      pending: [mentionComment],
      agentId: SELF,
      isSoleAgent: false,
      context,
      request: { sessionId: 1, taskId: 43764, agentId: SELF },
      signal: new AbortController().signal,
      materializeDeliveryContext: async (_request, events) => {
        order.push('context')
        expect(events).toMatchObject([{ id: 2 }])
        context.credentials.set(14, '<credential id="14" />')
      },
      materializeAttachmentPaths: async () => {
        order.push('attachments')
        return {}
      },
    })

    expect(order).toEqual(['context', 'attachments'])
    expect(text).toContain('<credential id="14" />')
  })
})
