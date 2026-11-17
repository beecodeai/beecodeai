import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import type { Attachment } from '@/lib/sdk/modules/attachment.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), info: vi.fn() } }))
vi.mock('@/components/picker-modal.js', () => ({ PickerModal: () => null }))
vi.mock('@/components/tasks/image-compress.js', () => ({
  IMAGE_COMPRESS_THRESHOLD_BYTES: 1024 * 1024,
  isCompressibleImage: (file: File) => file.type === 'image/jpeg' || file.type === 'image/png',
  shouldCompressImage: (file: File) => file.size > 1024 * 1024 && file.type === 'image/jpeg',
  compressImageForUpload: async () => ({
    file: new File(['small'], 'a.jpg', { type: 'image/jpeg' }),
    compressed: true,
    failed: false,
  }),
}))

const upload = vi.fn()
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    attachment: { upload },
    credential: { list: () => Promise.resolve([]) },
    repo: { list: () => Promise.resolve([]) },
  }),
}))

function uploaded(file: File): Attachment {
  return {
    id: 'att-a',
    attachmentRef: 'mention://attachment/att-a.jpg',
    filename: file.name,
    mediaType: file.type,
    sizeBytes: file.size,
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
      inlineAttachments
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

describe('TaskMessageEditor 大图压缩确认', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(URL, 'createObjectURL', {
      value: vi.fn(() => 'blob:preview'),
      configurable: true,
    })
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true })
    upload.mockResolvedValue(uploaded(new File(['small'], 'a.jpg', { type: 'image/jpeg' })))
  })

  it('hints once for a >1MiB format that cannot be compressed, then uploads it as-is', async () => {
    const onText = vi.fn()
    const gif = new File([new Uint8Array(1024 * 1024 + 1)], 'a.gif', { type: 'image/gif' })
    upload.mockResolvedValue(uploaded(gif))
    render(<Harness onText={onText} />)

    chooseImage(gif)

    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('此格式暂不支持压缩，已上传原图'))
    expect(screen.queryByText('上传图片')).not.toBeInTheDocument()
    await waitFor(() => expect(upload).toHaveBeenCalledOnce())
    expect(upload.mock.calls[0][0].file).toEqual(
      expect.objectContaining({ name: 'a.gif', type: 'image/gif' }),
    )
  })

  it('opens the sheet for a >1MiB JPEG, then uploads the compressed file', async () => {
    const onText = vi.fn()
    render(<Harness onText={onText} />)

    chooseImage(new File([new Uint8Array(1024 * 1024 + 1)], 'a.jpg', { type: 'image/jpeg' }))

    expect(await screen.findByText('上传图片')).toBeInTheDocument()
    expect(screen.getByText('默认压缩后上传，更快、更省空间。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '上传' }))

    await waitFor(() => expect(upload).toHaveBeenCalledOnce())
    expect(upload.mock.calls[0][0].file).toEqual(
      expect.objectContaining({ name: 'a.jpg', type: 'image/jpeg' }),
    )
    await waitFor(() => expect(onText).toHaveBeenCalled())
    expect(onText.mock.calls.at(-1)?.[0]).toContain('![a.jpg](mention://attachment/att-a.jpg)')
  })
})
