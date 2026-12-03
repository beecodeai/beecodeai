import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import { formatTaskEvent } from '../../src/services/event-formatter'
import { catchUpPageSchema } from '../../src/session-manager/server-client-contract'

const baseEvent = {
  id: 9,
  taskId: 1,
  authorId: null,
  authorType: 'system',
  authorTaskId: null,
  createdAt: 1,
  type: 'child_event',
  relatedTaskId: 2,
  workflowAction: 'accept',
  oldStage: 'developing',
  newStage: 'acceptance',
  content: '[子任务「Child」提交成果](mention://taskevent/2/9)',
}

function page(item: unknown) {
  return { agentIds: [], items: [item], readThroughEventId: 1, hasMore: false }
}

describe('catchUpPageSchema child_event', () => {
  it('accepts a valid system child_event', () => {
    expect(catchUpPageSchema.safeParse(page(baseEvent)).success).toBe(true)
  })

  it('rejects a child_event that names a system author id', () => {
    expect(catchUpPageSchema.safeParse(page({ ...baseEvent, authorId: 3 })).success).toBe(false)
  })

  it('briefing 字段透传到 formatter（未知字段不会丢）', () => {
    const parsed = catchUpPageSchema.safeParse(page({ ...baseEvent, briefing: true }))
    expect(parsed.success).toBe(true)
    if (parsed.success) expect(parsed.data.items[0]).toMatchObject({ briefing: true })
  })

  it('未知 workflow action 落到兜底，不整页拒绝', () => {
    // 宽进：Server 先加新动作时，旧 daemon 不能因为枚举不认识就丢掉整页事件。
    const parsed = catchUpPageSchema.safeParse(page({ ...baseEvent, workflowAction: 'nope' }))
    expect(parsed.success).toBe(true)
    if (parsed.success) expect(parsed.data.items[0]).toMatchObject({ content: baseEvent.content })
  })
})

describe('catchUpPageSchema 宽进边界', () => {
  const comment = {
    id: 10,
    taskId: 1,
    authorId: 3,
    authorType: 'agent',
    authorTaskId: 1,
    createdAt: 1,
    type: 'comment',
    content: '提案正文',
  }

  it('已知事件带额外字段不拒绝，仍按已知类型解析', () => {
    const parsed = catchUpPageSchema.safeParse(
      page({ ...comment, futureField: { nested: true }, futureFlag: 'x' }),
    )
    expect(parsed.success).toBe(true)
    if (parsed.success)
      expect(parsed.data.items[0]).toMatchObject({ type: 'comment', content: '提案正文' })
  })

  it('已知事件缺必填字段不整页拒绝（落到兜底，不冒充已知类型）', () => {
    const { content: _content, ...withoutContent } = comment
    const parsed = catchUpPageSchema.safeParse(
      page({ ...withoutContent, content: undefined, futureField: 1 }),
    )
    expect(parsed.success).toBe(true)
  })

  it('未知事件的 content 形态不可预知，也不整页拒绝', () => {
    const parsed = catchUpPageSchema.safeParse(
      page({ ...baseEvent, type: 'future_event', content: { nested: true } }),
    )
    expect(parsed.success).toBe(true)
  })

  it('author 一致性对兜底事件同样生效', () => {
    expect(
      catchUpPageSchema.safeParse(page({ ...baseEvent, type: 'future_event', authorId: 3 }))
        .success,
    ).toBe(false)
  })
})

describe('catchUpPageSchema taskIdentities', () => {
  it('accepts referenced Task titles alongside the event page', () => {
    const parsed = catchUpPageSchema.safeParse({
      ...page(baseEvent),
      taskIdentities: [{ id: 2, title: '子任务标题' }],
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) expect(parsed.data.taskIdentities).toEqual([{ id: 2, title: '子任务标题' }])
  })

  it('parses a page without taskIdentities (older Server)', () => {
    const parsed = catchUpPageSchema.safeParse(page(baseEvent))
    expect(parsed.success).toBe(true)
    if (parsed.success) expect(parsed.data.taskIdentities).toBeUndefined()
  })
})

describe('catchUpPageSchema task_triggered', () => {
  const triggered = {
    id: 10,
    taskId: 1,
    authorId: null,
    authorType: 'system',
    authorTaskId: null,
    createdAt: 1,
    type: 'task_triggered',
    content:
      '提示：先检查[上一任务实例](mention://task/2)的遗留事项，纳入当前任务一并处理；需要负责人决定的，在本任务重新呈报；',
    agentChanges: [{ action: 'assign_agent', agentId: 1 }],
  }

  it('保留 content/agentChanges 并交给 formatter', () => {
    const parsed = catchUpPageSchema.safeParse(page(triggered))
    expect(parsed.success).toBe(true)
    if (!parsed.success) return
    const event = parsed.data.items[0] as TaskEvent
    expect(event).toMatchObject({
      type: 'task_triggered',
      content: triggered.content,
      agentChanges: triggered.agentChanges,
    })
    const out = formatTaskEvent(event, 75)
    expect(out).toContain('提示：先检查')
    expect(out).toContain('mention://task/2')
  })
})

describe('catchUpPageSchema reaction', () => {
  const reaction = {
    id: 12,
    taskId: 1,
    authorId: 3,
    authorType: 'agent',
    authorTaskId: 1,
    createdAt: 1,
    type: 'reaction',
    content: '👍',
    reactionToEventId: 9,
  }

  it('accepts a reaction bound to a target event', () => {
    expect(catchUpPageSchema.safeParse(page(reaction)).success).toBe(true)
  })

  it('reaction 缺目标事件时落到兜底，不整页拒绝', () => {
    const { reactionToEventId: _ignored, ...incomplete } = reaction
    const parsed = catchUpPageSchema.safeParse(page(incomplete))
    expect(parsed.success).toBe(true)
    if (parsed.success) expect(parsed.data.items[0]).toMatchObject({ content: '👍' })
  })

  it('accept 保留阶段字段，渲染侧才能给出 stage', () => {
    const parsed = catchUpPageSchema.safeParse(
      page({
        ...reaction,
        workflowAction: 'accept',
        oldStage: 'developing',
        newStage: 'acceptance',
      }),
    )
    expect(parsed.success).toBe(true)
    if (parsed.success)
      expect(parsed.data.items[0]).toMatchObject({
        workflowAction: 'accept',
        oldStage: 'developing',
        newStage: 'acceptance',
      })
  })
})
