/**
 * CustomMention 回归测试 — 真实 TipTap Editor setContent/getJSON 往返
 *
 * 区别于 serialize-markdown.test.ts：本测试走真实的 TipTap/ProseMirror 链路
 * （editor.commands.setContent → editor.getJSON），覆盖属性被 schema 丢弃的
 * 真实 bug 场景。不加 CustomMention 时 credential 会退化为 agent。
 */
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { describe, expect, it, vi } from 'vitest'
import {
  CustomMention,
  createSubmitShortcutExtension,
  parseMarkdownToNodes,
  plainTextStarterKitOptions,
  serializeToMarkdown,
} from '@/components/mention-editor.js'

/** 创建带 CustomMention 的 TipTap Editor 实例 */
function createEditor(initialMarkdown: string): Editor {
  const nodes = parseMarkdownToNodes(initialMarkdown)
  const editor = new Editor({
    extensions: [StarterKit.configure(plainTextStarterKitOptions), CustomMention],
    content: {
      type: 'doc',
      content: [{ type: 'paragraph', content: nodes }],
    },
  })
  return editor
}

/** 走完整 setContent → getJSON → serialize 链路 */
function editorRoundTrip(markdown: string): string {
  const editor = createEditor(markdown)
  // setContent 触发 ProseMirror Node 创建（关键：category 必须在此处存活）
  const nodes = parseMarkdownToNodes(markdown)
  editor.commands.setContent({
    type: 'doc',
    content: [{ type: 'paragraph', content: nodes }],
  })
  // getJSON 序列化回 JSON（关键：category 必须在此处存活）
  const result = serializeToMarkdown(editor.getJSON())
  editor.destroy()
  return result
}

describe('CustomMention — TipTap Editor 真实往返', () => {
  it('credential mention 经过 TipTap setContent/getJSON 后仍是 credential', () => {
    const result = editorRoundTrip('[@LLM API Key](mention://credential/llm-apikey)')
    expect(result).toBe('[🔑 LLM API Key](mention://credential/llm-apikey)')
  })

  it('agent mention 经过 TipTap setContent/getJSON 后仍是 agent', () => {
    const result = editorRoundTrip('[@Claude](mention://agent/agent-1)')
    expect(result).toBe('[@Claude](mention://agent/agent-1)')
  })

  it('混合列表内所有 mention category 保持不变', () => {
    const input =
      '[@Claude](mention://agent/agent-1) 负责代码，[@LLM API Key](mention://credential/llm-apikey) 负责密钥'
    expect(editorRoundTrip(input)).toBe(
      '[@Claude](mention://agent/agent-1) 负责代码，[🔑 LLM API Key](mention://credential/llm-apikey) 负责密钥',
    )
  })

  it('credential mention 作为段落中间元素往返不变', () => {
    const input = '请使用 [@LLM API Key](mention://credential/llm-apikey) 提供的密钥'
    expect(editorRoundTrip(input)).toBe(
      '请使用 [🔑 LLM API Key](mention://credential/llm-apikey) 提供的密钥',
    )
  })

  it('schema 不注册会被序列化丢失的富文本节点和 mark', () => {
    const editor = createEditor('')

    expect(editor.schema.marks.link).toBeUndefined()
    expect(editor.schema.nodes.heading).toBeUndefined()
    expect(editor.schema.nodes.bulletList).toBeUndefined()
    expect(editor.schema.marks.bold).toBeUndefined()
    expect(editor.schema.marks.italic).toBeUndefined()
    expect(editor.schema.marks.underline).toBeUndefined()
    expect(editor.schema.marks.strike).toBeUndefined()
    expect(editor.schema.marks.code).toBeUndefined()
    editor.destroy()
  })

  it('粘贴 HTML 链接和富文本后只保留原始文本', () => {
    const editor = createEditor('')

    editor.commands.setContent(
      '<p><a href="https://example.com">https://example.com</a> <strong>bold</strong> <em>italic</em></p>',
    )

    expect(serializeToMarkdown(editor.getJSON())).toBe('https://example.com bold italic')
    expect(editor.getJSON()).toEqual({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'https://example.com bold italic' }],
        },
      ],
    })
    editor.destroy()
  })

  it('URL 后继续输入的文本不继承链接 mark', () => {
    const editor = createEditor('')

    editor.commands.insertContent('https://example.com ')
    editor.commands.insertContent('普通文本')

    expect(serializeToMarkdown(editor.getJSON())).toBe('https://example.com 普通文本')
    expect(editor.getJSON().content?.[0]?.content).toEqual([
      { type: 'text', text: 'https://example.com 普通文本' },
    ])
    editor.destroy()
  })
})

describe('输入区 chip 前缀 — 按类别区分', () => {
  function chipHTML(markdown: string): string {
    const editor = createEditor(markdown)
    const html = editor.getHTML()
    editor.destroy()
    return html
  }

  it('凭证显示 🔑、代码库显示 📚、智能体仍是 @', () => {
    const html = chipHTML(
      '[@LLM API Key](mention://credential/llm-apikey) [@example-repo](mention://repo/67) [@Claude](mention://agent/agent-1)',
    )

    // 不换行空格在 HTML 序列化里是 &nbsp;：emoji 和名称不会被折到两行
    expect(html).toContain('>🔑&nbsp;LLM API Key<')
    expect(html).toContain('>📚&nbsp;example-repo<')
    expect(html).toContain('>@Claude<')
  })

  it('带 emoji 前缀的历史内容解析后不会叠加前缀', () => {
    expect(editorRoundTrip('[🔑 LLM API Key](mention://credential/llm-apikey)')).toBe(
      '[🔑 LLM API Key](mention://credential/llm-apikey)',
    )
  })
})

describe('评论发送快捷键 — TipTap 真实键盘处理', () => {
  function createShortcutEditor(onSubmitShortcut?: () => void): Editor {
    const element = document.createElement('div')
    document.body.appendChild(element)
    return new Editor({
      element,
      extensions: [
        StarterKit.configure(plainTextStarterKitOptions),
        CustomMention,
        createSubmitShortcutExtension(() => onSubmitShortcut),
      ],
      content: '<p>hello</p>',
    })
  }

  function pressCtrlEnter(editor: Editor): KeyboardEvent {
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    editor.view.dom.dispatchEvent(event)
    return event
  }

  it('注册发送回调后 Ctrl+Enter 发送而不插入 HardBreak', () => {
    const onSubmitShortcut = vi.fn()
    const editor = createShortcutEditor(onSubmitShortcut)

    const event = pressCtrlEnter(editor)

    expect(onSubmitShortcut).toHaveBeenCalledOnce()
    expect(event.defaultPrevented).toBe(true)
    expect(serializeToMarkdown(editor.getJSON())).toBe('hello')
    editor.destroy()
  })

  it('未注册发送回调时 Ctrl+Enter 保留 HardBreak 默认行为', () => {
    const editor = createShortcutEditor()

    pressCtrlEnter(editor)

    expect(serializeToMarkdown(editor.getJSON())).toBe('\nhello')
    editor.destroy()
  })

  it('IME 组合输入期间 Ctrl+Enter 不发送也不插入 HardBreak', () => {
    const onSubmitShortcut = vi.fn()
    const editor = createShortcutEditor(onSubmitShortcut)
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    })

    editor.view.dom.dispatchEvent(event)

    expect(onSubmitShortcut).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
    expect(serializeToMarkdown(editor.getJSON())).toBe('hello')
    editor.destroy()
  })

  it('IME keyCode=229 时 Ctrl+Enter 不发送也不插入 HardBreak', () => {
    const onSubmitShortcut = vi.fn()
    const editor = createShortcutEditor(onSubmitShortcut)
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    Object.defineProperty(event, 'keyCode', { value: 229 })

    editor.view.dom.dispatchEvent(event)

    expect(onSubmitShortcut).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
    expect(serializeToMarkdown(editor.getJSON())).toBe('hello')
    editor.destroy()
  })
})
