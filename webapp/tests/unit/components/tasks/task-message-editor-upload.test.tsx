import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import type { Attachment } from '@/lib/sdk/modules/attachment.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'
import { MAX_CREDENTIAL_FILE_BYTES } from '@/utils/credential-files.js'

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('@/components/mention-editor.js', () => ({
  MentionEditor: () => <div />,
}))
vi.mock('@/components/picker-modal.js', () => ({
  PickerModal: ({ visible, items, groups, onSelect, secondaryTab }: any) => {
    const list = items ?? groups?.flatMap((group: any) => group.items) ?? []
    return visible ? (
      <div>
        {list.map((item: any) => (
          <button key={item.id} type="button" onClick={() => onSelect(item)}>
            {item.label}
          </button>
        ))}
        {secondaryTab?.content}
      </div>
    ) : null
  },
}))

const upload = vi.fn()
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    attachment: { upload },
    credential: { list: () => Promise.resolve([]) },
    repo: { list: () => Promise.resolve([]) },
  }),
}))

let attachmentRefSequence = 0

function attachment(file: File, id: string): Attachment {
  attachmentRefSequence += 1
  return {
    id,
    attachmentRef: `mention://attachment/${attachmentRefSequence}.txt`,
    filename: file.name,
    mediaType: file.type || 'application/octet-stream',
    sizeBytes: file.size,
    createdAt: Date.now(),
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

  function renderEditor(
    taskId?: string,
    onUploadingChange?: (blocked: boolean) => void,
    blockOnFailedUpload = false,
    allowTemporaryCredentials = false,
  ) {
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
          onUploadingChange={onUploadingChange}
          blockOnFailedUpload={blockOnFailedUpload}
          allowTemporaryCredentials={allowTemporaryCredentials}
        />
      )
    }
    return render(<Harness />)
  }

  it('native screenshot entry still calls its handler and is disabled while annotating', () => {
    const onScreenshot = vi.fn()
    const baseProps = {
      taskId: 1,
      text: '',
      onTextChange: () => undefined,
      attachments: [],
      onAttachmentsChange: () => undefined,
    }
    const { rerender } = render(<TaskMessageEditor {...baseProps} onScreenshot={onScreenshot} />)

    fireEvent.click(screen.getByTitle('图片标注'))
    expect(onScreenshot).toHaveBeenCalledOnce()

    rerender(<TaskMessageEditor {...baseProps} annotating onScreenshot={onScreenshot} />)
    expect(screen.getByTitle('图片标注')).toBeDisabled()
  })

  it('uploads before the Server has created the Task without taskId', async () => {
    const file = new File(['abc'], 'report.txt', { type: 'text/plain' })
    upload.mockResolvedValue(attachment(file, '0198a123-4567-7890-abcd-ef0123456789'))
    renderEditor(undefined)

    expect(screen.getByTitle('添加图片')).toBeEnabled()
    expect(screen.getByTitle('添加文件')).toBeEnabled()
    choose([file])

    await waitFor(() => expect(upload).toHaveBeenCalledOnce())
    expect(upload).toHaveBeenCalledWith({
      file,
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
    })
  })

  it('renders the temporary credential form inside the credential picker', () => {
    renderEditor('task-1', undefined, false, true)
    fireEvent.click(screen.getByTitle('引用凭证'))
    expect(screen.getByRole('button', { name: /选择文件/ })).toBeInTheDocument()
    expect(screen.getByLabelText('粘贴内容')).toBeInTheDocument()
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
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
    })
    await waitFor(() => expect(attachmentsChanged).toHaveBeenCalledOnce())
    expect(attachmentsChanged).toHaveBeenLastCalledWith([
      expect.objectContaining({
        id: 'att-1',
        contentRef: expect.stringMatching(/^mention:\/\/attachment\/\d+\.txt$/),
        name: 'report.txt',
        status: 'ready',
      }),
    ])
  })

  it('uploads multiple files and keeps every completed attachment', async () => {
    const files = [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')]
    upload.mockImplementation(({ file }: { file: File }) =>
      Promise.resolve(
        attachment(
          file,
          file.name === 'a.txt'
            ? '0198a123-4567-7890-abcd-ef0123456789'
            : '0198a123-4567-7890-abcd-ef0123456790',
        ),
      ),
    )
    renderEditor(undefined)

    choose(files)

    await waitFor(() => expect(attachmentsChanged).toHaveBeenCalledTimes(2))
    expect(attachmentsChanged).toHaveBeenLastCalledWith([
      expect.objectContaining({ name: 'a.txt' }),
      expect.objectContaining({ name: 'b.txt' }),
    ])
  })

  it('cancels an in-flight upload without turning it into a retry item', async () => {
    const file = new File(['abc'], 'cancel.bin')
    let signal: AbortSignal | undefined
    upload.mockImplementation(({ signal: uploadSignal }: { signal: AbortSignal }) => {
      signal = uploadSignal
      return new Promise((_resolve, reject) =>
        uploadSignal.addEventListener('abort', () => reject(new Error('cancelled')), {
          once: true,
        }),
      )
    })
    renderEditor(undefined)

    choose([file])
    const cancel = await screen.findByTitle('取消上传 cancel.bin')
    fireEvent.click(cancel)

    await waitFor(() => expect(signal?.aborted).toBe(true))
    expect(screen.queryByTitle('重试 cancel.bin')).not.toBeInTheDocument()
  })

  it('retains only the failed file and retries it with the same task identity', async () => {
    const file = new File(['abc'], 'retry.bin')
    const retry = deferred<Attachment>()
    const blocked = vi.fn()
    upload.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(retry.promise)
    renderEditor('task-1', blocked, true)

    choose([file])
    const card = await screen.findByRole('button', { name: '查看上传：retry.bin' })
    await waitFor(() => expect(blocked).toHaveBeenLastCalledWith(true))
    fireEvent.click(card)
    fireEvent.click(await screen.findByRole('button', { name: '重新上传' }))
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2))
    retry.resolve(attachment(file, 'att-retry'))

    await waitFor(() => expect(attachmentsChanged).toHaveBeenCalledOnce())
    await waitFor(() => expect(blocked).toHaveBeenLastCalledWith(false))
    expect(upload.mock.calls.map(([params]) => params.taskId)).toEqual(['task-1', 'task-1'])
  })

  it('uses the Server size and does not create a base64 preview for a large image', async () => {
    const file = new File(['image'], 'large.png', { type: 'image/png' })
    Object.defineProperty(file, 'size', { value: 9 * 1024 * 1024 })
    const reader = vi.spyOn(FileReader.prototype, 'readAsDataURL')
    upload.mockResolvedValue(attachment(file, 'att-large'))
    renderEditor('task-1')

    choose([file])

    // 附件条用 Server 返回的 sizeBytes，不在客户端读 base64 预览。
    await waitFor(() => {
      const last = attachmentsChanged.mock.calls.at(-1)?.[0]
      expect(last?.[0]?.size).toBe(9 * 1024 * 1024)
    })
    expect(reader).not.toHaveBeenCalled()
    reader.mockRestore()
  })

  it('stages a temporary credential file from the credential picker without uploading it', async () => {
    const file = new File(['secret'], 'account.env', { type: 'text/plain' })
    renderEditor('task-1', undefined, false, true)

    fireEvent.click(screen.getByTitle('引用凭证'))
    fireEvent.click(screen.getByRole('button', { name: /选择文件/ }))
    const input = document.querySelector<HTMLInputElement>(
      'input[data-testid="temporary-credential-input"]',
    )!
    const list = Object.create(FileList.prototype)
    Object.defineProperty(list, 'length', { value: 1 })
    Object.defineProperty(list, 0, { value: file })
    Object.defineProperty(input, 'files', { value: list, configurable: true })
    fireEvent.change(input)

    expect(upload).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(attachmentsChanged).toHaveBeenCalledWith([
        expect.objectContaining({
          name: 'account.env',
          status: 'staged-temporary-credential',
          file,
        }),
      ]),
    )
    expect(screen.getByRole('img', { name: '临时凭证' })).toBeInTheDocument()
  })

  it('stages a pasted temporary credential with fixed name and raw text', async () => {
    renderEditor('task-1', undefined, false, true)

    fireEvent.click(screen.getByTitle('引用凭证'))
    fireEvent.change(screen.getByLabelText('粘贴内容'), {
      target: { value: '  ghp_xxx\n' },
    })
    fireEvent.click(screen.getByRole('button', { name: '添加' }))

    expect(upload).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(attachmentsChanged).toHaveBeenCalledWith([
        expect.objectContaining({
          name: '临时凭证.txt',
          status: 'staged-temporary-credential',
          text: '  ghp_xxx\n',
        }),
      ]),
    )
    expect(screen.getByText('临时凭证.txt')).toBeInTheDocument()
  })

  it('disables paste confirm when content is empty or whitespace', async () => {
    renderEditor('task-1', undefined, false, true)

    fireEvent.click(screen.getByTitle('引用凭证'))

    expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('粘贴内容'), { target: { value: '   \n' } })
    expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
    expect(attachmentsChanged).not.toHaveBeenCalled()
  })

  it('blocks oversized paste with inline alert and keeps it unstaged', async () => {
    renderEditor('task-1', undefined, false, true)

    fireEvent.click(screen.getByTitle('引用凭证'))

    const oversized = 'x'.repeat(MAX_CREDENTIAL_FILE_BYTES + 1)
    fireEvent.change(screen.getByLabelText('粘贴内容'), { target: { value: oversized } })

    expect(screen.getByRole('alert')).toHaveTextContent('内容超过 100 KiB 上限')
    expect(screen.getByRole('button', { name: '添加' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '添加' }))
    expect(attachmentsChanged).not.toHaveBeenCalled()
  })

  it('does not offer temporary credentials before the Task exists', () => {
    renderEditor(undefined, undefined, false, true)

    fireEvent.click(screen.getByTitle('引用凭证'))

    expect(screen.queryByRole('button', { name: /选择文件/ })).not.toBeInTheDocument()
  })

  it('does not offer temporary credentials outside the Task detail composer', () => {
    renderEditor('task-1')

    fireEvent.click(screen.getByTitle('引用凭证'))

    expect(screen.queryByRole('button', { name: /选择文件/ })).not.toBeInTheDocument()
  })
})
