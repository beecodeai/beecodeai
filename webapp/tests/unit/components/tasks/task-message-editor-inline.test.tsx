/**
 * TaskMessageEditor 内联附件：真实编辑器下的上传链路。
 *
 * 用真实 TipTap 编辑器（不 mock MentionEditor），验证：
 * - 选文件后先在光标处插占位，上传完成后正文里出现标准 Markdown；
 * - 上传失败不写进正文（只有失败节点），并提示；
 * - 只有图片 / 文件时也能构成可发送的正文。
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import type { Attachment } from '@/lib/sdk/modules/attachment.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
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
    attachmentRef: `mention://attachment/${id}.png`,
    filename: name,
    mediaType: 'image/png',
    sizeBytes: 3,
    createdAt: 1,
  }
}

function chooseImage(file: File) {
  const input = [...document.querySelectorAll<HTMLInputElement>('input[type="file"]')].find(
    (candidate) => candidate.accept === 'image/*',
  )!
  const list = Object.create(FileList.prototype)
  Object.defineProperty(list, 'length', { value: 1 })
  Object.defineProperty(list, 0, { value: file })
  Object.defineProperty(input, 'files', { value: list, configurable: true })
  fireEvent.change(input)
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

describe('TaskMessageEditor 内联附件上传', () => {
  beforeEach(() => vi.clearAllMocks())

  it('上传完成后正文里是标准 Markdown 图片', async () => {
    upload.mockResolvedValue(uploaded('a.png', 'att-a'))
    const onText = vi.fn()
    render(<Harness onText={onText} />)

    await act(async () => {
      chooseImage(new File(['abc'], 'a.png', { type: 'image/png' }))
    })

    await waitFor(() => {
      expect(onText).toHaveBeenCalled()
    })
    const last = onText.mock.calls.at(-1)?.[0] as string
    expect(last).toContain('![a.png](mention://attachment/att-a.png)')
  })

  it('上传失败时不写进正文，并提示', async () => {
    upload.mockRejectedValue(new Error('offline'))
    const onText = vi.fn()
    render(<Harness onText={onText} />)

    await act(async () => {
      chooseImage(new File(['abc'], 'b.png', { type: 'image/png' }))
    })

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('b.png 上传失败'))
    // 正文里不会出现这张图的 Markdown（插占位时会补一个空格，所以只断言没有附件引用）
    expect(
      onText.mock.calls.every(([value]) => !String(value).includes('mention://attachment/')),
    ).toBe(true)
    // 失败节点还在编辑器里：浅红卡 + 警告三角，点开是详情层（节点上不放文字和按钮）
    expect(screen.getByLabelText('b.png 上传失败，查看详情')).toBeInTheDocument()
  })

  it('只有一张图、没有文字，正文也是可发送的 Markdown', async () => {
    upload.mockResolvedValue(uploaded('c.png', 'att-c'))
    const onText = vi.fn()
    render(<Harness onText={onText} />)

    await act(async () => {
      chooseImage(new File(['abc'], 'c.png', { type: 'image/png' }))
    })

    await waitFor(() => expect(onText).toHaveBeenCalled())
    const last = onText.mock.calls.at(-1)?.[0] as string
    expect(last.trim()).toBe('![c.png](mention://attachment/att-c.png)')
  })
})
