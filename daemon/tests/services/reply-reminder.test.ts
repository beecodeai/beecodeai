import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import {
  buildReplyReminder,
  observeReplyReminderEvents,
  STRONG_REMINDER,
  updateReplyReminderMembers,
} from '../../src/services/reply-reminder'
import type { SessionEntry } from '../../src/session/types'

function entry(agentId = 'agent-a'): SessionEntry {
  return { agentId } as SessionEntry
}

function event(overrides: Partial<TaskEvent> & Pick<TaskEvent, 'type'>): TaskEvent {
  return {
    id: 1,
    taskId: 'task-1',
    authorId: null,
    authorType: 'human',
    authorTaskId: null,
    createdAt: 1,
    content: 'please respond',
    ...overrides,
  } as TaskEvent
}

describe('Session reply reminder tracker', () => {
  it('classifies every content event as strong for a single-Agent Task', () => {
    const session = entry()
    updateReplyReminderMembers(session, ['agent-a'])
    observeReplyReminderEvents(session, [event({ type: 'comment' })])

    expect(session.replyReminder).toMatchObject({ strong: 1, soft: 0 })
    expect(buildReplyReminder(session)).toBe(STRONG_REMINDER.replace('N', '1'))
  })

  it('uses explicit mentions as strong and unmentioned content as soft for multiple Agents', () => {
    const session = entry()
    updateReplyReminderMembers(session, ['agent-a', 'agent-b'])
    observeReplyReminderEvents(session, [
      event({ id: 1, type: 'comment', content: 'general update' }),
      event({
        id: 2,
        type: 'comment',
        content: 'please act [@agent-a](mention://agent/agent-a)',
      }),
    ])

    expect(session.replyReminder).toMatchObject({ strong: 1, soft: 1 })
    expect(buildReplyReminder(session)).toContain('2 条评论未回复')
  })

  it('tracks System content and clears covered comments after the current Agent replies', () => {
    const session = entry()
    updateReplyReminderMembers(session, ['agent-a'])
    observeReplyReminderEvents(session, [
      event({ id: 1, type: 'auto_follow_up', authorType: 'system' }),
      event({ id: 2, type: 'pull_request_merged', authorType: 'system' }),
      event({ id: 3, type: 'comment', authorType: 'system' }),
    ])
    expect(session.replyReminder).toMatchObject({ strong: 3, soft: 0 })

    observeReplyReminderEvents(session, [
      event({
        id: 4,
        type: 'comment',
        authorType: 'agent',
        authorId: 'agent-a',
        authorTaskId: 'task-1',
        content: 'handled',
      }),
    ])
    expect(buildReplyReminder(session)).toBeNull()
  })
})
