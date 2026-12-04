/**
 * workfile 引用的解析 / 序列化。
 *
 * 大文件上传完成后只把 [原名](mention://workfile/<computerId>/<id>.<ext>)
 * 追加到草稿；输入区要能把它还原成内联文件节点，写回正文仍是同一条引用。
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

describe('workfile 引用：解析', () => {
  it('开启内联附件时进 attachmentFile 节点，key 用 computerId/id 稳定生成', () => {
    const nodes = parseMarkdownToNodes(
      '先解压 [备份.tar.gz](mention://workfile/12/345.gz) 再统计',
      undefined,
      { inlineAttachments: true },
    )
    expect(nodes).toEqual([
      { type: 'text', text: '先解压 ' },
      {
        type: 'attachmentFile',
        attrs: {
          key: 'workfile-12-345',
          name: '备份.tar.gz',
          src: 'mention://workfile/12/345.gz',
          status: 'ready',
          preview: null,
        },
      },
      { type: 'text', text: ' 再统计' },
    ])
  })

  it('图片语法进 attachmentImage 节点，不会退化成文件条', () => {
    const nodes = parseMarkdownToNodes('![标注图](mention://workfile/12/345.png)', undefined, {
      inlineAttachments: true,
    })
    expect(nodes).toEqual([
      {
        type: 'attachmentImage',
        attrs: {
          key: 'workfile-12-345',
          name: '标注图',
          src: 'mention://workfile/12/345.png',
          status: 'ready',
          preview: null,
        },
      },
    ])
  })

  it('还原被转义的下划线', () => {
    const nodes = parseMarkdownToNodes('[db_backup.bin](mention://workfile/3/9.bin)', undefined, {
      inlineAttachments: true,
    })
    expect(nodes[0]).toMatchObject({
      type: 'attachmentFile',
      attrs: { name: 'db_backup.bin' },
    })
  })

  it('没开启内联附件时保持纯文本（和不认识这个协议时一样）', () => {
    const markdown = '[备份.tar.gz](mention://workfile/12/345.gz)'
    expect(parseMarkdownToNodes(markdown, ['repo'])).toEqual([{ type: 'text', text: markdown }])
  })
})

describe('workfile 引用：序列化往返', () => {
  it('节点写回 Markdown 仍是同一条 workfile 引用', () => {
    const nodes = parseMarkdownToNodes(
      '[备份.tar.gz](mention://workfile/12/345.gz) 好了',
      undefined,
      { inlineAttachments: true },
    )
    const editor = new Editor({
      extensions: [
        StarterKit.configure(plainTextStarterKitOptions),
        CustomMention,
        ...createInlineAttachmentExtensions(runtime()),
      ],
      content: { type: 'doc', content: [{ type: 'paragraph', content: nodes }] },
    })
    const markdown = serializeToMarkdown(editor.getJSON())
    editor.destroy()
    expect(markdown).toBe('[备份.tar.gz](mention://workfile/12/345.gz) 好了')
  })
})
