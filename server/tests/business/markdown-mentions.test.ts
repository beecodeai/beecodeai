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
