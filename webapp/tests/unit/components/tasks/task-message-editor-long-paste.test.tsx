/**
 * TaskMessageEditor 长文本粘贴：真实 TipTap + 真实插件。
 *
 * 验证：
 * - 400 字以上粘贴转 .md 附件，链接文字是提取标题；
 * - 撤销把原文放回原位置，附件引用消失。
 */
import { act, render, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetInlineUploadsForTest } from '@/components/tasks/inline-attachment-upload-store.js'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import type { Attachment } from '@/lib/sdk/modules/attachment.js'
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

function Harness({ onText }: { onText: (value: string) => void }) {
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
    />
  )
}

function pasteText(target: Element, text: string) {
  const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent
  Object.defineProperty(event, 'clipboardData', {
    value: {
      items: [],
      getData: (type: string) => (type === 'text/plain' ? text : ''),
    },
  })
  return target.dispatchEvent(event)
}

describe('TaskMessageEditor 长文本粘贴', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetInlineUploadsForTest()
    upload.mockImplementation(({ file }) => Promise.resolve(uploaded(file.name, 'att-long')))
  })

  it('400 字以上粘贴转 Markdown 附件，链接文字是标题', async () => {
    const onText = vi.fn()
    render(<Harness onText={onText} />)
    const editor = document.querySelector('.ProseMirror')
    if (!editor) throw new Error('editor not found')
    const text = '# 需求说明\n\n' + '正文'.repeat(300)
    await act(async () => {
      pasteText(editor, text)
    })
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1))
    const firstCall = upload.mock.calls[0]
    if (!firstCall) throw new Error('upload not called')
    const file = (firstCall[0] as { file: File }).file
    expect(file.name).toBe('需求说明.md')
    expect(file.type).toBe('text/markdown')
    expect(await file.text()).toBe(text)
    await waitFor(() => {
      const last = onText.mock.calls.at(-1)?.[0] as string
      expect(last).toContain('[需求说明](mention://attachment/att-long.md)')
    })
  })

  it('撤销把原文放回原位置，附件引用消失', async () => {
    const onText = vi.fn()
    render(<Harness onText={onText} />)
    const editor = document.querySelector('.ProseMirror')
    if (!editor) throw new Error('editor not found')
    const text = '第一行标题\n\n' + '正文'.repeat(300)
    await act(async () => {
      pasteText(editor, text)
    })
    await waitFor(() => expect(toast.info).toHaveBeenCalled())
    const options = (toast.info as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(
      -1,
    )?.[1]
    const action = (options as { action?: { label: string; onClick: () => void } }).action
    expect(action?.label).toBe('粘贴为文本')
    await act(async () => {
      action?.onClick()
    })
    await waitFor(() => {
      const last = onText.mock.calls.at(-1)?.[0] as string
      expect(last).toContain('第一行标题')
      expect(last).not.toContain('mention://attachment/')
    })
  })
})
