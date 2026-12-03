import { describe, expect, it } from 'vitest'
import { hasDirectUserMention, isBriefingComment } from '../../src/task-briefing.js'
import { taskEventRow } from '../../src/task-events.js'

function row(overrides: Record<string, unknown>) {
  return {
    id: 1,
    taskId: 1,
    type: 'comment',
    authorId: 7,
    authorType: 'agent',
    authorTaskId: 1,
    createdAt: 1,
    content: '',
    agentChanges: null,
    relatedTaskId: null,
    workflowAction: null,
    oldStage: null,
    newStage: null,
    reactionToEventId: null,
    externalSourceKey: null,
    programTokenId: null,
    ...overrides,
  }
}

describe('hasDirectUserMention', () => {
  it('只认链接文字以 @ 开头的 user mention', () => {
    expect(hasDirectUserMention('[@boss](mention://user/1) 提案')).toBe(true)
    expect(hasDirectUserMention('[boss](mention://user/1) 普通引用')).toBe(false)
    expect(hasDirectUserMention('[@agent](mention://agent/2) 点名 Agent')).toBe(false)
    expect(hasDirectUserMention('没有 mention')).toBe(false)
    expect(hasDirectUserMention(null)).toBe(false)
  })

  it('代码块里的 mention 不算', () => {
    expect(hasDirectUserMention('```\n[@boss](mention://user/1)\n```')).toBe(false)
  })
})

describe('isBriefingComment', () => {
  it('comment + agent + 直接 @ 用户才是呈报', () => {
    expect(
      isBriefingComment({
        type: 'comment',
        authorType: 'agent',
        content: '[@boss](mention://user/1) x',
      }),
    ).toBe(true)
    expect(
      isBriefingComment({
        type: 'comment',
        authorType: 'agent',
        content: '[boss](mention://user/1) x',
      }),
    ).toBe(false)
    expect(
      isBriefingComment({
        type: 'comment',
        authorType: 'user',
        content: '[@x](mention://user/1) x',
      }),
    ).toBe(false)
    expect(
      isBriefingComment({
        type: 'comment',
        authorType: 'programToken',
        content: '[@x](mention://user/1) x',
      }),
    ).toBe(false)
    expect(
      isBriefingComment({
        type: 'auto_follow_up',
        authorType: 'system',
        content: '[@x](mention://user/1)',
      }),
    ).toBe(false)
  })
})

describe('taskEventRow 的 briefing 投影', () => {
  it('呈报评论带 briefing: true', () => {
    const projected = taskEventRow(row({ content: '[@boss](mention://user/1) 提案正文' }))
    expect(projected.briefing).toBe(true)
  })

  it('普通评论、用户评论、程序令牌消息都不带', () => {
    expect(taskEventRow(row({ content: '过程评论' })).briefing).toBeUndefined()
    expect(
      taskEventRow(
        row({
          authorType: 'user',
          authorId: 1,
          authorTaskId: null,
          content: '[@x](mention://user/1)',
        }),
      ).briefing,
    ).toBeUndefined()
    expect(
      taskEventRow(
        row({
          programTokenId: 3,
          content: '[@x](mention://user/1) 邮件轮询',
        }),
      ).briefing,
    ).toBeUndefined()
  })
})
