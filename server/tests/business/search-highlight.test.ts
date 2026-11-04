import { describe, expect, it } from 'vitest'
import { parseHighlightedText, selectSearchMatch } from '../../src/search/search-highlight.js'

describe('search highlight JSON contract', () => {
  it('splits custom markers into ordered plain JSON parts', () => {
    expect(
      parseHighlightedText('Error: <s>Unsupported</s> <s>runtime</s> type', '<s>', '</s>'),
    ).toEqual({
      parts: [
        { text: 'Error: ', highlighted: false },
        { text: 'Unsupported', highlighted: true },
        { text: ' ', highlighted: false },
        { text: 'runtime', highlighted: true },
        { text: ' type', highlighted: false },
      ],
    })
  })

  it('keeps HTML and Markdown source as text rather than interpreting it', () => {
    expect(parseHighlightedText('<b>raw</b> **<s>match</s>**', '<s>', '</s>')).toEqual({
      parts: [
        { text: '<b>raw</b> **', highlighted: false },
        { text: 'match', highlighted: true },
        { text: '**', highlighted: false },
      ],
    })
  })

  it('returns the content fragment only when the content itself has a highlight', () => {
    expect(selectSearchMatch({ content: 'event <s>match</s>' }, '<s>', '</s>')).toEqual({
      parts: [
        { text: 'event ', highlighted: false },
        { text: 'match', highlighted: true },
      ],
    })
    expect(selectSearchMatch({ content: 'body <s>match</s>' }, '<s>', '</s>')).toEqual({
      parts: [
        { text: 'body ', highlighted: false },
        { text: 'match', highlighted: true },
      ],
    })
  })

  it('returns empty parts when only the title matched or there is no content', () => {
    // 纯标题命中：任务文档只有 title；描述/事件文档 content 不含高亮时也不能拿来当摘要。
    expect(selectSearchMatch({}, '<s>', '</s>')).toEqual({ parts: [] })
    expect(selectSearchMatch({ content: 'plain body' }, '<s>', '</s>')).toEqual({ parts: [] })
  })

  it('rejects malformed marker output instead of returning marker text', () => {
    expect(() => parseHighlightedText('broken <s>match', '<s>', '</s>')).toThrow(
      'InvalidSearchHighlight',
    )
  })
})
