import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import {
  buildReplyReminder,
  observeReplyReminderEvents,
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

describe('Session reply reminder tracker', () => {
  it('classifies a comment as strong for a single-Agent Task', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838])
    observeReplyReminderEvents(session, [event({ type: 'comment' })])

    expect(session.replyReminder).toMatchObject({ strong: 1, soft: 0 })
    expect(buildReplyReminder(session)).toBe(
      STRONG_REMINDER.replace('{taskId}', '1017').replace('{count}', '1'),
    )
  })

  it('uses explicit mentions as strong and unmentioned content as soft for multiple Agents', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838, 603396])
    observeReplyReminderEvents(session, [
      event({ id: 1, type: 'comment', content: 'general update' }),
      event({
        id: 2,
        type: 'comment',
        content: 'please act [@agent-a](mention://agent/529838)',
      }),
    ])

    expect(session.replyReminder).toMatchObject({ strong: 1, soft: 1 })
    expect(buildReplyReminder(session)).toContain('本任务（#1017）有 2 条评论未回复')
  })

  it('counts auto_follow_up as a reply-required event', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838])
    observeReplyReminderEvents(session, [
      event({ id: 1, type: 'auto_follow_up', authorType: 'system' }),
    ])

    expect(session.replyReminder).toMatchObject({ strong: 1, soft: 0 })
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

    expect(session.replyReminder).toMatchObject({ strong: 1, soft: 0 })
  })

  it('does not count child_event or pull_request_merged notifications', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838])
    observeReplyReminderEvents(session, [
      event({ id: 1, type: 'child_event', authorType: 'system' }),
      event({ id: 2, type: 'pull_request_merged', authorType: 'system' }),
    ])

    expect(buildReplyReminder(session)).toBeNull()
  })

  it('clears covered comments after the current Agent replies', () => {
    const session = entry()
    updateReplyReminderMembers(session, [529838])
    observeReplyReminderEvents(session, [
      event({ id: 1, type: 'auto_follow_up', authorType: 'system' }),
      event({ id: 2, type: 'comment', authorType: 'system' }),
    ])
    expect(session.replyReminder).toMatchObject({ strong: 2, soft: 0 })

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
    expect(buildReplyReminder(session)).toBeNull()
  })

  it('names the session task in the reminder', () => {
    const session = entry(529838, 43406)
    updateReplyReminderMembers(session, [529838])
    observeReplyReminderEvents(session, [event({ type: 'comment' })])

    expect(buildReplyReminder(session)).toContain('#43406')
  })

  it('keeps each task session reminder scoped to its own task', () => {
    const first = entry(529838, 43406)
    const second = entry(529838, 43564)
    updateReplyReminderMembers(first, [529838])
    updateReplyReminderMembers(second, [529838])

    observeReplyReminderEvents(first, [
      event({ id: 1, taskId: 43406, type: 'comment', content: 'please respond' }),
    ])

    expect(buildReplyReminder(first)).toContain('#43406')
    expect(second.replyReminder).toMatchObject({ strong: 0, soft: 0 })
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
    expect(session.replyReminder).toMatchObject({ strong: 0, soft: 1 })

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
    expect(session.replyReminder).toMatchObject({ strong: 0, soft: 1 })
    expect(buildReplyReminder(session)).toContain('1 条评论未 @ 你')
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
    expect(session.replyReminder).toMatchObject({ strong: 0, soft: 0 })
    expect(buildReplyReminder(session)).toBeNull()
  })
})
