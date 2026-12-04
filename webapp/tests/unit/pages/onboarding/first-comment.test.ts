import { describe, expect, it } from 'vitest'
import { FIRST_COMMENT_TEXT, firstComment } from '@/pages/onboarding/first-comment'

describe('firstComment', () => {
  it('正文 @ 与成员指令由同一个 agentId 生成', () => {
    expect(firstComment(7)).toEqual({
      content: `[@小爪](mention://agent/7) ${FIRST_COMMENT_TEXT}`,
      agentChanges: [{ action: 'assign_agent', agentId: 7 }],
    })
  })

  it('不同 agentId 的正文与成员指令始终一致', () => {
    for (const agentId of [1, 12, 345]) {
      const comment = firstComment(agentId)
      const mentioned = comment.content.match(/mention:\/\/agent\/(\d+)/g) ?? []
      expect(mentioned).toEqual([`mention://agent/${agentId}`])
      expect(comment.agentChanges).toEqual([{ action: 'assign_agent', agentId }])
    }
  })
})
