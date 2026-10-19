import { describe, expect, it } from 'vitest'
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
  workflowAction: 'request-review',
  oldStage: 'developing',
  newStage: 'reviewing',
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

  it('rejects an unknown workflow action', () => {
    expect(
      catchUpPageSchema.safeParse(page({ ...baseEvent, workflowAction: 'nope' })).success,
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

  it('rejects a reaction without its target event id', () => {
    const { reactionToEventId: _ignored, ...incomplete } = reaction
    expect(catchUpPageSchema.safeParse(page(incomplete)).success).toBe(false)
  })
})
