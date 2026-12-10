/**
 * 长文本粘贴自动转附件：插件放行条件与上传态。
 *
 * 覆盖：含图片放行（不误拦图片粘贴）、>10 MiB 放行（不丢内容）、上传中 onUploadingChange
 * 置 true（发送 / 保存被挡住）、连续粘贴两份长文各自独立成段。
 */
import { act, render, waitFor } from '@testing-library/react'
import { useRef, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MentionEditor, type MentionEditorRef } from '@/components/mention-editor.js'
import type { InlineAttachmentRuntime } from '@/components/tasks/inline-attachment-extensions.js'
import { resetInlineUploadsForTest } from '@/components/tasks/inline-attachment-upload-store.js'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import type { Attachment } from '@/lib/sdk/modules/attachment.js'
import { ATTACHMENT_UPLOAD_MAX_BYTES } from '@/lib/sdk/modules/attachment.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), info: vi.fn() } }))
vi.mock('@/components/picker-modal.js', () => ({ PickerModal: () => null }))

const upload = vi.fn()
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    attachment: { upload },
    credential: { list: () => Promise.resolve([]) },
    repo: { list: () => Promise.resolve([]) },
  }),
}))

function uploaded(name: string, id: string): Attachment {
  return {
    id,
    attachmentRef: 'mention://attachment/' + id + '.md',
    filename: name,
    mediaType: 'text/markdown',
    sizeBytes: 3,
    createdAt: 1,
  }
}

function dispatchPaste(editor: Element, text: string, items: Array<{ type: string }> = []) {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', {
    value: {
      // 模拟真实 ClipboardItem：intake 会调 getAsFile 收集图片
      items: items.map((item) => ({ ...item, getAsFile: () => null })),
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    },
  })
  return editor.dispatchEvent(event)
}

function Harness({
  onText,
  onUploadingChange,
}: {
  onText: (value: string) => void
  onUploadingChange?: (uploading: boolean) => void
}) {
  const [text, setText] = useState('')
  const [attachments] = useState<TaskDraftAttachment[]>([])
  return (
    <TaskMessageEditor
      taskId={1}
      text={text}
      onTextChange={(value) => {
        setText(value)
        onText(value)
      }}
      attachments={attachments}
      onAttachmentsChange={() => undefined}
      onUploadingChange={onUploadingChange}
    />
  )
}

describe('长文本粘贴：放行条件与上传态', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetInlineUploadsForTest()
  })

  it('剪贴板含图片时放行：不转附件，图片仍走原链路', async () => {
    const onText = vi.fn()
    render(<Harness onText={onText} />)
    const editor = document.querySelector('.ProseMirror')
    if (!editor) throw new Error('editor not found')
    const text = '正文'.repeat(400)
    await act(async () => {
      dispatchPaste(editor, text, [{ type: 'image/png' }])
    })
    // 没有转附件；文本按默认粘贴进入正文
    expect(upload).not.toHaveBeenCalled()
    const last = onText.mock.calls.at(-1)?.[0] as string
    expect(last).toContain('正文')
    expect(last).not.toContain('mention://attachment/')
  })

  it('超过 10 MiB 时放行：按原样粘贴，不丢内容', async () => {
    const onText = vi.fn()
    render(<Harness onText={onText} />)
    const editor = document.querySelector('.ProseMirror')
    if (!editor) throw new Error('editor not found')
    const text = 'a'.repeat(ATTACHMENT_UPLOAD_MAX_BYTES + 1)
    await act(async () => {
      dispatchPaste(editor, text)
    })
    expect(upload).not.toHaveBeenCalled()
    const last = onText.mock.calls.at(-1)?.[0] as string
    expect(last.length).toBeGreaterThan(ATTACHMENT_UPLOAD_MAX_BYTES)
  })

  it('上传中 onUploadingChange 置 true，完成后置 false（发送 / 保存被挡住）', async () => {
    let resolveUpload: ((value: Attachment) => void) | undefined
    upload.mockImplementation(
      ({ file }: { file: File }) =>
        new Promise<Attachment>((resolve) => {
          resolveUpload = () => resolve(uploaded(file.name, 'att-uploading'))
        }),
    )
    const onUploadingChange = vi.fn()
    render(<Harness onText={() => undefined} onUploadingChange={onUploadingChange} />)
    const editor = document.querySelector('.ProseMirror')
    if (!editor) throw new Error('editor not found')

    await act(async () => {
      dispatchPaste(editor, '# 上传中标题\n\n' + '正文'.repeat(300))
    })
    await waitFor(() => expect(onUploadingChange).toHaveBeenCalledWith(true))

    await act(async () => {
      resolveUpload?.(uploaded('x.md', 'att-uploading'))
    })
    await waitFor(() => expect(onUploadingChange).toHaveBeenLastCalledWith(false))
  })
})

describe('长文本粘贴：连续粘贴各自成段', () => {
  function Harness2() {
    const ref = useRef<MentionEditorRef>(null)
    const [text, setText] = useState('')
    const runtime: InlineAttachmentRuntime = {
      actions: {
        current: {
          onPreview: () => undefined,
          onRemoved: () => undefined,
          isLiveUpload: () => false,
        },
      },
    }
    const insert = (name: string, id: string) => {
      ref.current?.ensureLongTextPasteSeparator()
      ref.current?.insertAttachmentPlaceholders(
        [
          {
            key: 'k-' + id,
            name,
            type: 'file',
            status: 'ready',
            src: 'mention://attachment/' + id + '.md',
          },
        ],
        { focus: false },
      )
    }
    return (
      <div>
        <MentionEditor ref={ref} content="" onChange={setText} inlineAttachments={runtime} />
        <button type="button" onClick={() => insert('第一篇', '1')}>
          first
        </button>
        <button type="button" onClick={() => insert('第二篇', '2')}>
          second
        </button>
        <pre data-testid="text">{text}</pre>
      </div>
    )
  }

  it('第二份粘贴前有上一个附件节点时也另起一段', async () => {
    const { getByRole, getByTestId } = render(<Harness2 />)
    const editor = document.querySelector('.ProseMirror') as HTMLElement
    editor.focus()
    await act(async () => {
      getByRole('button', { name: 'first' }).click()
    })
    await waitFor(() =>
      expect(getByTestId('text').textContent).toContain('mention://attachment/1.md'),
    )
    // 光标回到文档末尾（第一个附件之后）
    await act(async () => {
      getByTestId('text').click()
      editor.focus()
    })
    await act(async () => {
      getByRole('button', { name: 'second' }).click()
    })
    await waitFor(() => {
      const value = getByTestId('text').textContent ?? ''
      expect(value).toContain('mention://attachment/1.md')
      expect(value).toContain('mention://attachment/2.md')
      // 两个附件节点在不同段落：各自独立成行
      const paragraphs = Array.from(editor.querySelectorAll('p')).filter((node) =>
        node.querySelector('.inline-attachment'),
      )
      expect(paragraphs).toHaveLength(2)
      expect(paragraphs[0]?.textContent).toContain('第一篇')
      expect(paragraphs[1]?.textContent).toContain('第二篇')
    })
  })
})
