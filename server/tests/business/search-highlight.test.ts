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

  it('prefers Event content, then highlighted Task content, then Task title', () => {
    expect(
      selectSearchMatch(
        { kind: 'event', title: 'ignored', content: 'event <s>match</s>' },
        '<s>',
        '</s>',
      ),
    ).toEqual({
      parts: [
        { text: 'event ', highlighted: false },
        { text: 'match', highlighted: true },
      ],
    })
    expect(
      selectSearchMatch(
        { kind: 'task', title: '<s>title</s>', content: 'body <s>match</s>' },
        '<s>',
        '</s>',
      ),
    ).toEqual({
      parts: [
        { text: 'body ', highlighted: false },
        { text: 'match', highlighted: true },
      ],
    })
    expect(
      selectSearchMatch(
        { kind: 'task', title: '<s>title</s>', content: 'plain body' },
        '<s>',
        '</s>',
      ),
    ).toEqual({ parts: [{ text: 'title', highlighted: true }] })
    expect(
      selectSearchMatch({ kind: 'attachment', content: '附件 <s>match</s>' }, '<s>', '</s>'),
    ).toEqual({
      parts: [
        { text: '附件 ', highlighted: false },
        { text: 'match', highlighted: true },
      ],
    })
  })

  it('rejects malformed marker output instead of returning marker text', () => {
    expect(() => parseHighlightedText('broken <s>match', '<s>', '</s>')).toThrow(
      'InvalidSearchHighlight',
    )
  })
})
