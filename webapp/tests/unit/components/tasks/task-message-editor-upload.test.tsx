import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import type { Attachment } from '@/lib/sdk/modules/attachment.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('@/components/mention-editor.js', () => ({ MentionEditor: () => <div /> }))
vi.mock('@/components/picker-modal.js', () => ({ PickerModal: () => null }))

const upload = vi.fn()
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    attachment: { upload },
    credential: { list: () => Promise.resolve([]) },
    repo: { list: () => Promise.resolve([]) },
  }),
}))

function attachment(file: File, id: string): Attachment {
  return {
    id,
    attachmentRef: `attachment://${id}`,
    filename: file.name,
    mediaType: file.type || 'application/octet-stream',
    sizeBytes: file.size,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function choose(files: File[]) {
  const inputs = document.querySelectorAll<HTMLInputElement>('input[type="file"]')
  const input = [...inputs].find((candidate) => !candidate.accept)!
  const list = Object.create(FileList.prototype)
  Object.defineProperty(list, 'length', { value: files.length })
  files.forEach((file, index) => {
    Object.defineProperty(list, index, { value: file })
  })
  Object.defineProperty(input, 'files', { value: list, configurable: true })
  fireEvent.change(input)
}

describe('TaskMessageEditor canonical Attachment upload', () => {
  const attachmentsChanged = vi.fn()

  beforeEach(() => vi.clearAllMocks())

  function renderEditor(taskId?: string) {
    function Harness() {
      const [attachments, setAttachments] = useState<TaskDraftAttachment[]>([])
      return (
        <TaskMessageEditor
          taskId={taskId}
          text=""
          onTextChange={() => undefined}
          attachments={attachments}
          onAttachmentsChange={(next) => {
            attachmentsChanged(next)
            setAttachments(next)
          }}
        />
      )
    }
    return render(<Harness />)
  }

  it('disables upload before the Server has created the Task', () => {
    renderEditor(undefined)
    expect(screen.getByTitle('创建任务后可添加图片')).toBeDisabled()
    expect(screen.getByTitle('创建任务后可添加文件')).toBeDisabled()
    expect(upload).not.toHaveBeenCalled()
  })

  it('sends the real taskId and stores only the Server id/contentRef', async () => {
    const file = new File(['abc'], 'report.txt', { type: 'text/plain' })
    upload.mockResolvedValue(attachment(file, 'att-1'))
    renderEditor('task-1')

    choose([file])

    await waitFor(() => expect(upload).toHaveBeenCalledOnce())
    expect(upload).toHaveBeenCalledWith({
      taskId: 'task-1',
      file,
      onProgress: expect.any(Function),
    })
    await waitFor(() => expect(attachmentsChanged).toHaveBeenCalledOnce())
    expect(attachmentsChanged).toHaveBeenLastCalledWith([
      expect.objectContaining({
        id: 'att-1',
        contentRef: 'attachment://att-1',
        name: 'report.txt',
        status: 'ready',
      }),
    ])
  })

  it('retains only the failed file and retries it with the same task identity', async () => {
    const file = new File(['abc'], 'retry.bin')
    const retry = deferred<Attachment>()
    upload.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(retry.promise)
    renderEditor('task-1')

    choose([file])
    await screen.findByTitle('重试 retry.bin')
    fireEvent.click(screen.getByTitle('重试 retry.bin'))
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2))
    retry.resolve(attachment(file, 'att-retry'))

    await waitFor(() => expect(attachmentsChanged).toHaveBeenCalledOnce())
    expect(upload.mock.calls.map(([params]) => params.taskId)).toEqual(['task-1', 'task-1'])
  })

  it('uses the Server size and does not create a base64 preview for a large image', async () => {
    const file = new File(['image'], 'large.png', { type: 'image/png' })
    Object.defineProperty(file, 'size', { value: 9 * 1024 * 1024 })
    const reader = vi.spyOn(FileReader.prototype, 'readAsDataURL')
    upload.mockResolvedValue(attachment(file, 'att-large'))
    renderEditor('task-1')

    choose([file])

    await screen.findByText('9.0 MB')
    expect(reader).not.toHaveBeenCalled()
    reader.mockRestore()
  })
})
