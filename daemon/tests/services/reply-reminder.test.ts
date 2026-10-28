import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import {
  buildReplyReminder,
  clearReplyReminderPending,
  observeReplyReminderEvents,
  SOFT_REMINDER,
  STRONG_REMINDER,
  updateReplyReminderMembers,
} from '../../src/services/reply-reminder'
import type { SessionEntry } from '../../src/session/types'

function entry(agentId = 529838, taskId = 1017): SessionEntry {
  return { agentId, taskId } as SessionEntry
}

function event(overrides: Partial<TaskEvent> & Pick<TaskEvent, 'type'>): TaskEvent {
  return {
    id: 1,
    taskId: 1017,
    authorId: null,
    authorType: 'user',
    authorTaskId: null,
    createdAt: 1,
    content: 'please respond',
    ...overrides,
  } as TaskEvent
}

function render(template: string, count: number, ids: string): string {
  return template.replace('{count}', String(count)).replace('{eventIds}', ids)
}

describe('Session reply reminder tracker', () => {
  it('classifies a comment as strong for a single-Agent Task', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838])
    observeReplyReminderEvents(session, [event({ type: 'comment' })])

    expect(session.replyReminder).toMatchObject({ pending: [{ id: 1, strong: true }] })
    expect(buildReplyReminder(session)).toBe(render(STRONG_REMINDER, 1, '1'))
  })

  it('uses explicit mentions as strong and unmentioned content as soft for multiple Agents', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838, 603396])
    observeReplyReminderEvents(session, [
      event({ id: 1, type: 'comment', content: 'general update' }),
      event({ id: 2, type: 'comment', content: 'please act [@agent-a](mention://agent/529838)' }),
    ])

    expect(session.replyReminder).toMatchObject({
      pending: [
        { id: 1, strong: false },
        { id: 2, strong: true },
      ],
    })
    expect(buildReplyReminder(session)).toBe(render(STRONG_REMINDER, 2, '1、2'))
  })

  it('counts auto_follow_up as a reply-required event', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838])
    observeReplyReminderEvents(session, [
      event({ id: 1, type: 'auto_follow_up', authorType: 'system' }),
    ])

    expect(session.replyReminder).toMatchObject({ pending: [{ id: 1, strong: true }] })
  })

  it('counts workflow_action as a reply-required event', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838])
    observeReplyReminderEvents(session, [
      event({
        id: 1,
        type: 'workflow_action',
        authorType: 'agent',
        authorId: 603396,
        authorTaskId: 1017,
        content: 'reject: 需要补充',
      }),
    ])

    expect(session.replyReminder).toMatchObject({ pending: [{ id: 1, strong: true }] })
  })

  it('does not count child_event or pull_request_merged notifications', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838])
    observeReplyReminderEvents(session, [
      event({ id: 1, type: 'child_event', authorType: 'system' }),
      event({ id: 2, type: 'pull_request_merged', authorType: 'system' }),
    ])

    expect(session.replyReminder).toMatchObject({ pending: [] })
    expect(buildReplyReminder(session)).toBeNull()
  })

  it('clears covered comments after the current Agent replies', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838])
    observeReplyReminderEvents(session, [
      event({ id: 1, type: 'auto_follow_up', authorType: 'system' }),
      event({ id: 2, type: 'comment', authorType: 'system' }),
    ])
    expect(session.replyReminder).toMatchObject({ pending: [{ id: 1 }, { id: 2 }] })

    observeReplyReminderEvents(session, [
      event({
        id: 3,
        type: 'comment',
        authorType: 'agent',
        authorId: 529838,
        authorTaskId: 1017,
        content: 'handled',
      }),
    ])
    expect(session.replyReminder).toMatchObject({ pending: [] })
    expect(buildReplyReminder(session)).toBeNull()
  })

  it('lists event ids and does not repeat the task id', () => {
    const session = entry(529838, 43406)
    updateReplyReminderMembers(session, [529838])
    observeReplyReminderEvents(session, [event({ id: 250237, type: 'comment' })])

    const reminder = buildReplyReminder(session)
    expect(reminder).toContain('事件：250237')
    expect(reminder).not.toContain('#43406')
  })

  it('keeps each task session reminder scoped to its own task', () => {
    const first = entry(529838, 43406)
    const second = entry(529838, 43564)
    updateReplyReminderMembers(first, [529838])
    updateReplyReminderMembers(second, [529838])

    observeReplyReminderEvents(first, [
      event({ id: 1, taskId: 43406, type: 'comment', content: 'please respond' }),
    ])

    expect(buildReplyReminder(first)).toContain('事件：1')
    expect(second.replyReminder).toMatchObject({ pending: [] })
    expect(buildReplyReminder(second)).toBeNull()
  })

  it('does not count an accept comment as an unreplied comment', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838, 603396])
    observeReplyReminderEvents(session, [
      event({
        id: 1,
        type: 'comment',
        authorType: 'agent',
        authorId: 603396,
        authorTaskId: 1017,
        content: '复核：136/136 通过，无 blocking',
        workflowAction: 'accept',
      }),
    ])

    expect(buildReplyReminder(session)).toBeNull()
  })

  it('does not count reactions as unreplied comments', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838, 603396])
    observeReplyReminderEvents(session, [
      event({ id: 1, type: 'comment', content: 'general update' }),
    ])
    expect(session.replyReminder).toMatchObject({ pending: [{ id: 1, strong: false }] })

    observeReplyReminderEvents(session, [
      event({
        id: 2,
        type: 'reaction',
        authorType: 'agent',
        authorId: 603396,
        authorTaskId: 1017,
        content: '👍',
        reactionToEventId: 1,
      }),
    ])
    expect(session.replyReminder).toMatchObject({ pending: [{ id: 1, strong: false }] })
    expect(buildReplyReminder(session)).toBe(render(SOFT_REMINDER, 1, '1'))
  })

  it('clears the reminder when the current Agent reacts', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838])
    observeReplyReminderEvents(session, [
      event({ id: 1, type: 'comment', content: 'please respond' }),
    ])
    expect(buildReplyReminder(session)).not.toBeNull()

    observeReplyReminderEvents(session, [
      event({
        id: 2,
        type: 'reaction',
        authorType: 'agent',
        authorId: 529838,
        authorTaskId: 1017,
        content: '👍',
        reactionToEventId: 1,
      }),
    ])
    expect(session.replyReminder).toMatchObject({ pending: [] })
    expect(buildReplyReminder(session)).toBeNull()
  })

  it('does not list the same event twice', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838])
    observeReplyReminderEvents(session, [event({ id: 1, type: 'comment' })])
    observeReplyReminderEvents(session, [event({ id: 1, type: 'comment' })])

    expect(session.replyReminder).toMatchObject({ pending: [{ id: 1, strong: true }] })
  })

  it('clears the current batch after the reminder is enqueued', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838])
    observeReplyReminderEvents(session, [event({ id: 1, type: 'comment' })])
    expect(buildReplyReminder(session)).not.toBeNull()

    clearReplyReminderPending(session)

    expect(session.replyReminder).toMatchObject({ pending: [] })
    expect(buildReplyReminder(session)).toBeNull()
  })

  it('pins the literal reminder wording', () => {
    const strong = entry(529838, 43406)
    updateReplyReminderMembers(strong, [529838])
    observeReplyReminderEvents(strong, [event({ id: 1, type: 'comment' })])
    const strongText = buildReplyReminder(strong)
    expect(strongText).toContain('你之前已经收到并读过')
    expect(strongText).toContain('事件：1')
    expect(strongText).not.toContain('不是新消息')
    expect(strongText).not.toContain('在本任务内')
    expect(strongText).not.toContain('#43406')

    const soft = entry(529838, 1017)
    updateReplyReminderMembers(soft, [529838, 603396])
    observeReplyReminderEvents(soft, [event({ id: 2, type: 'comment', content: 'general update' })])
    const softText = buildReplyReminder(soft)
    expect(softText).toContain('未 @ 你')
    expect(softText).toContain('你之前已经收到并读过')
    expect(softText).toContain('事件：2')
    expect(softText).toContain('不必回复')
  })
})
