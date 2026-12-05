import { describe, expect, it } from 'vitest'
import { hasUnreadMention } from '@/lib/unread-mentions'

describe('hasUnreadMention', () => {
  it('@ 水位高于已读水位 → 有未读 @', () => {
    expect(hasUnreadMention({ status: 'open', lastMentionEventId: 5 }, 4)).toBe(true)
  })

  it('已读到 @ 之后 → 没有未读 @', () => {
    expect(hasUnreadMention({ status: 'open', lastMentionEventId: 5 }, 5)).toBe(false)
    expect(hasUnreadMention({ status: 'open', lastMentionEventId: 5 }, 6)).toBe(false)
  })

  it('从没被 @ 过 → 没有未读 @', () => {
    expect(hasUnreadMention({ status: 'open', lastMentionEventId: null }, 0)).toBe(false)
  })

  it('关闭的任务不算未读 @', () => {
    expect(hasUnreadMention({ status: 'closed', lastMentionEventId: 5 }, 0)).toBe(false)
  })
})
