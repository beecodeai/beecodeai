import { describe, expect, it } from 'vitest'
import { extractMentions } from '../../src/markdown-mentions.js'

describe('extractMentions taskEventRefs', () => {
  it('collects taskevent refs as structured taskId/eventId without touching taskIds', () => {
    const mentions = extractMentions(
      '[甲](mention://taskevent/12/34) [乙](mention://taskevent/5/6)',
    )
    expect(mentions.taskEventRefs).toEqual([
      { taskId: 12, eventId: 34 },
      { taskId: 5, eventId: 6 },
    ])
    expect(mentions.taskIds).toEqual([])
    expect(mentions.unknownMentionUrls).toEqual([])
  })

  it.each([
    'mention://taskevent/12',
    'mention://taskevent/12/34/56',
    'mention://taskevent/a/34',
    'mention://taskevent/12/b',
    'mention://taskevent/0/1',
    'mention://taskevent/12/0',
  ])('treats malformed ref %s as unknown', (href) => {
    const mentions = extractMentions(`[x](${href})`)
    expect(mentions.taskEventRefs).toEqual([])
    expect(mentions.unknownMentionUrls).toEqual([href])
  })
})

describe('extractMentions userIds', () => {
  it('collects direct human mentions in document order and de-duplicates', () => {
    const mentions = extractMentions(
      '[@甲](mention://user/12) text [@乙](mention://agent/3) [@甲](mention://user/12) [@丙](mention://user/5)',
    )
    expect(mentions.userIds).toEqual([12, 5])
    expect(mentions.agentIds).toEqual([3])
  })

  it('普通引用（链接文字不以 @ 开头）不通知、不分配', () => {
    const mentions = extractMentions('[甲](mention://user/12) [乙](mention://agent/3) 只是提到名字')
    expect(mentions.userIds).toEqual([])
    expect(mentions.agentIds).toEqual([])
  })

  it.each(['mention://user/0', 'mention://user/a'])(
    'treats malformed user ref %s as unknown',
    (href) => {
      const mentions = extractMentions(`[x](${href})`)
      expect(mentions.userIds).toEqual([])
      expect(mentions.unknownMentionUrls).toEqual([href])
    },
  )
})
