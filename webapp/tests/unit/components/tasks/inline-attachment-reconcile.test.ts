/**
 * 内联附件对账：文档里出现 status=uploading、但上传表已经没有这个 key 的节点，
 * 对账插件要把它标成 failed（否则它永远挡着发送）；反过来，还在传的绝不能被误标。
 *
 * 两条都跑真实的 ProseMirror 插件（不 mock），因为回归就出在
 * 「插件问 isLiveUpload 时拿到的是不是真的在途」这一步。
 */
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { describe, expect, it, vi } from 'vitest'
import {
  createInlineAttachmentExtensions,
  INLINE_ATTACHMENT_IMAGE,
  type InlineAttachmentStatus,
} from '@/components/tasks/inline-attachment-extensions.js'

function createEditor(
  isLiveUpload: (key: string) => boolean,
  onAnchored: (key: string, anchor: number) => void = vi.fn(),
) {
  const actions = {
    current: {
      onPreview: vi.fn(),
      onRemoved: vi.fn(),
      isLiveUpload,
      onAnchored,
    },
  }
  return new Editor({
    element: document.createElement('div'),
    extensions: [StarterKit, ...createInlineAttachmentExtensions({ actions })],
    content: '<p></p>',
  })
}

function insertUploading(editor: Editor) {
  editor.commands.setContent({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          {
            type: INLINE_ATTACHMENT_IMAGE,
            attrs: { key: 'k1', name: 'a.png', src: null, status: 'uploading', preview: null },
          },
        ],
      },
    ],
  })
}

function insertPending(editor: Editor) {
  editor.commands.setContent({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          {
            type: INLINE_ATTACHMENT_IMAGE,
            attrs: {
              key: 'p1',
              name: 'shot.png',
              src: null,
              status: 'pending',
              preview: 'data:image/png;base64,x',
            },
          },
        ],
      },
    ],
  })
}

function hasImage(editor: Editor): boolean {
  let found = false
  editor.state.doc.descendants((node) => {
    if (node.type.name === INLINE_ATTACHMENT_IMAGE) found = true
  })
  return found
}

/** 读文档里第一张内联图的状态；没有就抛，免得断言在空文档上假通过 */
function firstStatus(editor: Editor): InlineAttachmentStatus {
  let status: InlineAttachmentStatus | null = null
  editor.state.doc.descendants((node) => {
    if (status || node.type.name !== INLINE_ATTACHMENT_IMAGE) return
    status = node.attrs.status as InlineAttachmentStatus
  })
  if (!status) throw new Error('文档里没有内联图片节点')
  return status
}

describe('内联附件对账', () => {
  it('登记在途的上传不许被对账改状态', () => {
    const editor = createEditor(() => true)
    insertUploading(editor)

    // 上传还在跑的时候，用户继续在输入框里打字（每次改动都会触发对账）
    editor.commands.insertContentAt(1, 'x')

    expect(firstStatus(editor)).toBe('uploading')
    editor.destroy()
  })

  it('对账把每个附件的文档坐标回写出来（文字字符 + 每个内联节点算 1）', () => {
    const anchors: Array<[string, number]> = []
    const editor = createEditor(
      () => true,
      (key, anchor) => anchors.push([key, anchor]),
    )
    insertUploading(editor)

    // 节点前面没有文字：坐标 0
    expect(anchors.at(-1)).toEqual(['k1', 0])

    // 在节点前面打两个字：坐标跟着变成 2
    editor.commands.insertContentAt(1, 'ab')
    expect(anchors.at(-1)).toEqual(['k1', 2])

    // 在它前面再插一个内联节点：旁边那个节点也算 1
    editor.commands.insertContentAt(3, {
      type: INLINE_ATTACHMENT_IMAGE,
      attrs: { key: 'k2', name: 'b.png', src: null, status: 'uploading', preview: null },
    })
    expect(anchors.at(-1)).toEqual(['k1', 3])
    editor.destroy()
  })

  it('登记在途的 pending 截图不会被对账删掉', () => {
    const editor = createEditor(() => true)
    insertPending(editor)
    editor.commands.insertContentAt(1, 'x')
    expect(hasImage(editor)).toBe(true)
    editor.destroy()
  })

  it('撤销恢复的 pending 没有在途上传，由对账直接删掉，不能停在可发送状态', () => {
    let live = true
    const editor = createEditor(() => live)
    insertPending(editor)
    live = false
    editor.commands.insertContentAt(1, 'x')
    expect(hasImage(editor)).toBe(false)
    editor.destroy()
  })

  it('没登记在途的 uploading 节点由对账兜底标成失败', () => {
    let live = true
    const editor = createEditor(() => live)
    insertUploading(editor)

    // 典型场景：撤销把旧的上传中节点恢复回来，但那张图的上传早就结束了
    live = false
    editor.commands.insertContentAt(1, 'x')

    expect(firstStatus(editor)).toBe('failed')
    editor.destroy()
  })
})
