/**
 * 10 MiB 分流：≤10 MiB 仍走原附件上传；>10 MiB（含图片）先确认再走大文件队列。
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import type { Attachment } from '@/lib/sdk/modules/attachment.js'
import { useLargeFileUploadStore } from '@/services/large-file-upload-store.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'

const mocks = vi.hoisted(() => ({
  upload: vi.fn(),
  startUpload: vi.fn(),
  uploadChunk: vi.fn(),
  cancelUpload: vi.fn(),
}))

vi.mock('sonner', () => ({ toast: { error: vi.fn(), info: vi.fn() } }))
vi.mock('@/components/picker-modal.js', () => ({ PickerModal: () => null }))
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    attachment: { upload: mocks.upload },
    workfile: {
      startUpload: mocks.startUpload,
      uploadChunk: mocks.uploadChunk,
      cancelUpload: mocks.cancelUpload,
    },
    credential: { list: () => Promise.resolve([]) },
    repo: { list: () => Promise.resolve([]) },
  }),
}))

const MiB = 1024 * 1024
const WORKFILE_REF = 'mention://workfile/1/1.bin'

function sizedFile(name: string, size: number, type = 'application/octet-stream'): File {
  // >10 MiB 走分片读取：内容必须真的有这么大，否则流提前结束（源与声明大小不符）。
  const payload = size > 10 * MiB ? new Uint8Array(size) : 'x'
  const value = new File([payload], name, { type })
  Object.defineProperty(value, 'size', { value: size })
  return value
}

function attachment(name: string): Attachment {
  return {
    id: 'att-1',
    attachmentRef: 'mention://attachment/att-1.bin',
    filename: name,
    mediaType: 'application/octet-stream',
    sizeBytes: 3,
    createdAt: 1,
  }
}

function resetStore() {
  const state = useLargeFileUploadStore.getState()
  for (const job of Object.values(state.jobs)) state.cancel(job.id)
  useLargeFileUploadStore.setState({ jobs: {}, sendingTasks: {}, visibleTaskId: null })
}

function choose(files: File[]) {
  const input = [...document.querySelectorAll<HTMLInputElement>('input[type="file"]')].find(
    (candidate) => !candidate.accept,
  )!
  const list = Object.create(FileList.prototype)
  Object.defineProperty(list, 'length', { value: files.length })
  files.forEach((file, index) => {
    Object.defineProperty(list, index, { value: file })
  })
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

beforeEach(() => {
  resetStore()
  vi.clearAllMocks()
  mocks.upload.mockImplementation(({ file }: { file: File }) =>
    Promise.resolve(attachment(file.name)),
  )
  mocks.startUpload.mockResolvedValue({ workfileRef: WORKFILE_REF })
  mocks.uploadChunk.mockImplementation(({ offset }: { offset: number }) =>
    Promise.resolve({ receivedBytes: offset + 8 * MiB }),
  )
})

afterEach(() => resetStore())

describe('TaskMessageEditor 10 MiB 分流', () => {
  it('正好 10 MiB 仍走普通附件上传，不弹上传大文件', async () => {
    render(<Harness onText={vi.fn()} />)

    await act(async () => {
      choose([sizedFile('exact.bin', 10 * MiB)])
    })

    await waitFor(() => expect(mocks.upload).toHaveBeenCalledOnce())
    expect(screen.queryByText('上传大文件')).not.toBeInTheDocument()
    expect(mocks.startUpload).not.toHaveBeenCalled()
  })

  it('10 MiB + 1 字节先弹确认抽屉，确认后才 start 并传完插入引用', async () => {
    const onText = vi.fn()
    render(<Harness onText={onText} />)

    await act(async () => {
      choose([sizedFile('big.bin', 10 * MiB + 1)])
    })

    expect(screen.getByText('上传大文件')).toBeInTheDocument()
    expect(
      screen.getByText('文件保存在运行任务的电脑上，任务关闭后不可用；上传完成后加入输入框。'),
    ).toBeInTheDocument()
    expect(mocks.upload).not.toHaveBeenCalled()
    expect(mocks.startUpload).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '上传' }))
    })

    await waitFor(() =>
      expect(mocks.startUpload).toHaveBeenCalledWith({
        taskId: 1,
        filename: 'big.bin',
      }),
    )
    await waitFor(() => {
      const last = onText.mock.calls.at(-1)?.[0] as string
      expect(last).toContain(`[big.bin](${WORKFILE_REF})`)
    })
    expect(mocks.upload).not.toHaveBeenCalled()
  })

  it('>10 MiB 图片也不压缩、不弹上传图片，直接走大文件确认', async () => {
    render(<Harness onText={vi.fn()} />)

    await act(async () => {
      choose([sizedFile('huge.png', 10 * MiB + 1, 'image/png')])
    })

    expect(screen.getByText('上传大文件')).toBeInTheDocument()
    expect(screen.queryByText('上传图片')).not.toBeInTheDocument()
    expect(mocks.upload).not.toHaveBeenCalled()
  })

  it('混合选择：小文件直接上传，大文件进确认抽屉', async () => {
    render(<Harness onText={vi.fn()} />)

    await act(async () => {
      choose([sizedFile('small.bin', 1024), sizedFile('large.bin', 30 * MiB)])
    })

    await waitFor(() => expect(mocks.upload).toHaveBeenCalledOnce())
    expect(screen.getByText('上传大文件')).toBeInTheDocument()
    expect(screen.getByText('已选 1 个 · 共 30.0 MiB')).toBeInTheDocument()
  })
})
