import { describe, expect, it } from 'vitest'
import { serializeToMarkdown } from '@/components/mention-editor.js'

describe('serializeToMarkdown', () => {
  it('空内容返回空字符串', () => {
    expect(serializeToMarkdown({})).toBe('')
    expect(serializeToMarkdown({ content: [] })).toBe('')
  })

  it('单段落纯文本', () => {
    const json = {
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }],
    }
    expect(serializeToMarkdown(json)).toBe('hello')
  })

  it('多段落之间用 \\n\\n 分隔', () => {
    const json = {
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'line1' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'line2' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'line3' }] },
      ],
    }
    expect(serializeToMarkdown(json)).toBe('line1\n\nline2\n\nline3')
  })

  it('段落内 hardBreak 转为 \\n', () => {
    const json = {
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'line1' },
            { type: 'hardBreak' },
            { type: 'text', text: 'line2' },
          ],
        },
      ],
    }
    expect(serializeToMarkdown(json)).toBe('line1\nline2')
  })

  it('混合段落和 hardBreak', () => {
    const json = {
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'a' },
            { type: 'hardBreak' },
            { type: 'text', text: 'b' },
          ],
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'c' },
            { type: 'hardBreak' },
            { type: 'text', text: 'd' },
          ],
        },
      ],
    }
    expect(serializeToMarkdown(json)).toBe('a\nb\n\nc\nd')
  })

  it('mention 节点序列化为 markdown 链接', () => {
    const json = {
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '请 ' },
            { type: 'mention', attrs: { id: 'agent-1', label: 'Claude' } },
            { type: 'text', text: ' 处理' },
          ],
        },
      ],
    }
    expect(serializeToMarkdown(json)).toBe('请 [@Claude](mention://agent/agent-1) 处理')
  })

  it('mention 中的特殊字符正确编码', () => {
    const json = {
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'mention',
              attrs: { id: 'agent%201', label: 'Agent One' },
            },
          ],
        },
      ],
    }
    expect(serializeToMarkdown(json)).toBe('[@Agent One](mention://agent/agent%201)')
  })

  it('空段落不影响输出', () => {
    const json = {
      content: [
        { type: 'paragraph', content: [] },
        { type: 'paragraph', content: [{ type: 'text', text: 'only this' }] },
      ],
    }
    expect(serializeToMarkdown(json)).toBe('\n\nonly this')
  })

  it('doc 层级直接包含子节点（无 paragraph 包裹）', () => {
    // 某些情况下 TipTap 可能返回无 paragraph 包裹的结构
    const json = {
      content: [{ type: 'text', text: 'raw text' }],
    }
    expect(serializeToMarkdown(json)).toBe('raw text')
  })
})
