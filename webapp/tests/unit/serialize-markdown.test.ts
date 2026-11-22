import { describe, expect, it } from 'vitest'
import { parseMarkdownToNodes, serializeToMarkdown } from '@/components/mention-editor.js'

/** 辅助: parse → serialize 往返 */
function roundTrip(markdown: string): string {
  const nodes = parseMarkdownToNodes(markdown)
  const json = {
    type: 'doc' as const,
    content: [{ type: 'paragraph' as const, content: nodes }],
  }
  return serializeToMarkdown(json)
}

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

describe('parseMarkdownToNodes', () => {
  it('纯文本', () => {
    const nodes = parseMarkdownToNodes('hello')
    expect(nodes).toEqual([{ type: 'text', text: 'hello' }])
  })

  it('空字符串', () => {
    const nodes = parseMarkdownToNodes('')
    expect(nodes).toEqual([])
  })

  it('mention 节点 label 不含 @ 前缀', () => {
    const nodes = parseMarkdownToNodes('请 [@Claude](mention://agent/agent-1) 处理')
    expect(nodes).toHaveLength(3)
    expect(nodes[1]).toEqual({
      type: 'mention',
      attrs: { id: 'agent-1', label: 'Claude', category: 'agent' },
    })
  })

  it('mention 在开头', () => {
    const nodes = parseMarkdownToNodes('[@Claude](mention://agent/agent-1) 处理')
    expect(nodes).toHaveLength(2)
    expect(nodes[0]).toEqual({
      type: 'mention',
      attrs: { id: 'agent-1', label: 'Claude', category: 'agent' },
    })
  })

  it('仅 mention 无文本', () => {
    const nodes = parseMarkdownToNodes('[@Claude](mention://agent/agent-1)')
    expect(nodes).toHaveLength(1)
    expect(nodes[0]).toEqual({
      type: 'mention',
      attrs: { id: 'agent-1', label: 'Claude', category: 'agent' },
    })
  })
})

describe('parse → serialize 往返', () => {
  it('普通 mention 往返不变', () => {
    const result = roundTrip('请 [@Claude](mention://agent/agent-1) 处理')
    expect(result).toBe('请 [@Claude](mention://agent/agent-1) 处理')
  })

  it('mention 在开头往返不变', () => {
    const result = roundTrip('[@Claude](mention://agent/agent-1) 你好')
    expect(result).toBe('[@Claude](mention://agent/agent-1) 你好')
  })

  it('多个 mention 往返不变', () => {
    const input = '[@Claude](mention://agent/agent-1) 和 [@Boss](mention://agent/agent-2) 协作'
    expect(roundTrip(input)).toBe(input)
  })

  it('@@ 污染数据 round-trip 后归一化', () => {
    // 旧 bug 产生的污染内容：markdown 层有两个 @
    const result = roundTrip('[@@Claude](mention://agent/agent-1)')
    expect(result).toBe('[@Claude](mention://agent/agent-1)')
  })

  it('@@@@ 多 @ 归一化', () => {
    const result = roundTrip('[@@@@Claude](mention://agent/agent-1)')
    expect(result).toBe('[@Claude](mention://agent/agent-1)')
  })

  it('credential mention 往返使用 🔑 前缀', () => {
    const result = roundTrip('[@LLM API Key](mention://credential/llm-apikey)')
    expect(result).toBe('[🔑 LLM API Key](mention://credential/llm-apikey)')
  })

  it('repo mention 往返使用 📚 前缀', () => {
    const result = roundTrip('[@example-repo](mention://repo/67)')
    expect(result).toBe('[📚 example-repo](mention://repo/67)')
  })

  it('混合 agent 和 credential mention 往返使用新前缀', () => {
    const input =
      '[@Claude](mention://agent/agent-1) 负责代码，[@LLM API Key](mention://credential/llm-apikey) 负责密钥'
    expect(roundTrip(input)).toBe(
      '[@Claude](mention://agent/agent-1) 负责代码，[🔑 LLM API Key](mention://credential/llm-apikey) 负责密钥',
    )
  })
})
