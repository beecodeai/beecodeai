/**
 * 内联附件的 Markdown 往返。
 *
 * 输入区里的图片 / 文件节点必须和评论正文的 Markdown 一一对应：
 * - 解析：![名称](mention://attachment/…) → 图片节点，[名称](…) → 文件节点；
 * - 序列化：只有 ready 的节点写回 Markdown，上传中 / 失败不写；
 * - 没开启内联附件时（表单里的编辑器）整段保持纯文本，行为和以前一致。
 */
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { describe, expect, it } from 'vitest'
import {
  CustomMention,
  parseMarkdownToNodes,
  plainTextStarterKitOptions,
  serializeToMarkdown,
} from '@/components/mention-editor.js'
import {
  createInlineAttachmentExtensions,
  type InlineAttachmentActions,
  type InlineAttachmentRuntime,
} from '@/components/tasks/inline-attachment-extensions.js'

function runtime(): InlineAttachmentRuntime {
  const actions: { current: InlineAttachmentActions | null } = {
    current: {
      onPreview: () => undefined,
      onRetry: () => true,
      onRemoved: () => undefined,
      isLiveUpload: () => false,
    },
  }
  return { actions }
}

function roundTrip(markdown: string): string {
  const nodes = parseMarkdownToNodes(markdown, undefined, { inlineAttachments: true })
  const editor = new Editor({
    extensions: [
      StarterKit.configure(plainTextStarterKitOptions),
      CustomMention,
      ...createInlineAttachmentExtensions(runtime()),
    ],
    content: { type: 'doc', content: [{ type: 'paragraph', content: nodes }] },
  })
  const result = serializeToMarkdown(editor.getJSON())
  editor.destroy()
  return result
}

describe('内联附件：解析', () => {
  it('图片 Markdown → attachmentImage 节点', () => {
    const nodes = parseMarkdownToNodes(
      '看这个 ![截图.png](mention://attachment/12.png)',
      undefined,
      {
        inlineAttachments: true,
      },
    )
    expect(nodes).toEqual([
      { type: 'text', text: '看这个 ' },
      {
        type: 'attachmentImage',
        attrs: {
          key: null,
          name: '截图.png',
          src: 'mention://attachment/12.png',
          status: 'ready',
          progress: 100,
          preview: null,
        },
      },
    ])
  })

  it('文件 Markdown → attachmentFile 节点', () => {
    const nodes = parseMarkdownToNodes('[规范.pdf](mention://attachment/7.pdf)', undefined, {
      inlineAttachments: true,
    })
    expect(nodes).toEqual([
      {
        type: 'attachmentFile',
        attrs: {
          key: null,
          name: '规范.pdf',
          src: 'mention://attachment/7.pdf',
          status: 'ready',
          progress: 100,
          preview: null,
        },
      },
    ])
  })

  it('没开启内联附件时保持纯文本（表单里的编辑器不受影响）', () => {
    const nodes = parseMarkdownToNodes('![截图.png](mention://attachment/12.png)', ['repo'])
    expect(nodes).toEqual([{ type: 'text', text: '![截图.png](mention://attachment/12.png)' }])
  })

  it('还原被转义的下划线，文件名不带反斜杠', () => {
    const nodes = parseMarkdownToNodes('[sshd\\_config](mention://attachment/3.bin)', undefined, {
      inlineAttachments: true,
    })
    const first = nodes[0]
    expect(first?.type).toBe('attachmentFile')
    expect((first?.attrs as { name?: string } | undefined)?.name).toBe('sshd_config')
  })
})

describe('内联附件：序列化往返', () => {
  it('图片单独占一段（评论里按块渲染），前后文字顺序不变', () => {
    expect(roundTrip('看这个 ![截图.png](mention://attachment/12.png) 对')).toBe(
      '看这个\n\n![截图.png](mention://attachment/12.png)\n\n对',
    )
  })

  it('文件是句中链接，保持内联', () => {
    expect(roundTrip('[规范.pdf](mention://attachment/7.pdf) 在这里')).toBe(
      '[规范.pdf](mention://attachment/7.pdf) 在这里',
    )
    expect(roundTrip('规范见附件 [规范.pdf](mention://attachment/7.pdf) 你看下')).toBe(
      '规范见附件 [规范.pdf](mention://attachment/7.pdf) 你看下',
    )
  })

  it('和 mention 混排时两者都保留', () => {
    const markdown = '[@Claude](mention://agent/1) 看 ![图.png](mention://attachment/9.png)'
    expect(roundTrip(markdown)).toBe(
      '[@Claude](mention://agent/1) 看\n\n![图.png](mention://attachment/9.png)',
    )
  })

  it('草稿往返稳定：正文有分段，解析回输入区仍是一行', () => {
    const stored = '看这个\n\n![截图.png](mention://attachment/12.png)\n\n对'
    const nodes = parseMarkdownToNodes(stored, undefined, { inlineAttachments: true })
    // 输入区里图前后不留空行（仍然跟着文字走）
    expect(nodes[0]).toEqual({ type: 'text', text: '看这个' })
    expect(nodes[1]?.type).toBe('attachmentImage')
    expect(nodes[2]).toEqual({ type: 'text', text: '对' })
    // 再写回正文还是同样的分段
    expect(roundTrip(stored)).toBe(stored)
  })

  it('只有一张图时不多出空行', () => {
    expect(roundTrip('![图.png](mention://attachment/9.png)')).toBe(
      '![图.png](mention://attachment/9.png)',
    )
  })

  it('文件名里的下划线写回时转义', () => {
    expect(roundTrip('[sshd_config](mention://attachment/3.bin)')).toBe(
      '[sshd\\_config](mention://attachment/3.bin)',
    )
  })
})

describe('内联附件：只有 ready 才写进 Markdown', () => {
  function serializeNodes(nodes: unknown[]): string {
    return serializeToMarkdown({ content: [{ type: 'paragraph', content: nodes }] } as never)
  }

  it('uploading 不写', () => {
    expect(
      serializeNodes([
        {
          type: 'attachmentImage',
          attrs: { key: 'k1', name: 'a.png', src: null, status: 'uploading', progress: 30 },
        },
      ]),
    ).toBe('')
  })

  it('failed 不写', () => {
    expect(
      serializeNodes([
        {
          type: 'attachmentFile',
          attrs: { key: 'k2', name: 'b.pdf', src: null, status: 'failed', progress: 0 },
        },
      ]),
    ).toBe('')
  })

  it('ready 才写，且图片用 ! 前缀', () => {
    expect(
      serializeNodes([
        {
          type: 'attachmentImage',
          attrs: { key: 'k3', name: 'c.png', src: 'mention://attachment/5.png', status: 'ready' },
        },
      ]),
    ).toBe('![c.png](mention://attachment/5.png)')
  })
})
