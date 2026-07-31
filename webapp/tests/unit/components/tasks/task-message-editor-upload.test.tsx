import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskMessageEditor } from '@/components/tasks/task-message-editor.js'
import type { TaskDraftAttachment } from '@/services/task-draft-store.js'

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('@/components/mention-editor.js', () => ({
  MentionEditor: () => <div />,
}))
vi.mock('@/components/picker-modal.js', () => ({ PickerModal: () => null }))

const upload = vi.fn()
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    upload: { upload },
    credential: { list: () => Promise.resolve([]) },
    repo: { list: () => Promise.resolve([]) },
  }),
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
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

describe('TaskMessageEditor upload retry', () => {
  const attachmentsChanged = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
  })

  function renderEditor() {
    function Harness() {
      const [attachments, setAttachments] = useState<TaskDraftAttachment[]>([])
      return (
        <TaskMessageEditor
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

  it('retains only the failed file and retries it from zero before appending once', async () => {
    const file = new File(['abc'], 'retry.bin', { type: 'application/octet-stream' })
    const retry = deferred<{ path: string }>()
    upload.mockRejectedValueOnce(new Error('offline')).mockImplementationOnce((_file, progress) => {
      progress(0)
      return retry.promise
    })
    renderEditor()

    choose([file])
    await screen.findByTitle('重试 retry.bin')
    expect(upload).toHaveBeenCalledTimes(1)
    expect(upload.mock.calls[0][0]).toBe(file)

    fireEvent.click(screen.getByTitle('重试 retry.bin'))
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2))
    expect(upload.mock.calls[1][0]).toBe(file)
    expect(screen.queryByTitle('重试 retry.bin')).toBeNull()
    retry.resolve({ path: '20260731/retry.bin' })

    await waitFor(() =>
      expect(attachmentsChanged).toHaveBeenLastCalledWith([
        expect.objectContaining({ path: '20260731/retry.bin', name: 'retry.bin' }),
      ]),
    )
    expect(attachmentsChanged).toHaveBeenCalledTimes(1)
  })

  it('keeps concurrent successes independent from a failed file', async () => {
    const first = deferred<{ path: string }>()
    const second = deferred<{ path: string }>()
    const goodA = new File(['a'], 'a.bin')
    const bad = new File(['b'], 'bad.bin')
    const goodB = new File(['c'], 'b.bin')
    upload
      .mockImplementationOnce(() => first.promise)
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => second.promise)
    renderEditor()

    choose([goodA, bad, goodB])
    second.resolve({ path: '20260731/b.bin' })
    first.resolve({ path: '20260731/a.bin' })

    await screen.findByTitle('重试 bad.bin')
    await waitFor(() => expect(attachmentsChanged).toHaveBeenCalledTimes(2))
    const final = attachmentsChanged.mock.calls.at(-1)![0]
    expect(final.map((attachment: { path: string }) => attachment.path).sort()).toEqual([
      '20260731/a.bin',
      '20260731/b.bin',
    ])
  })

  it('shows the completed attachment size returned by the upload', async () => {
    const file = new File([new Uint8Array(1024)], 'sized.bin')
    upload.mockResolvedValue({ path: '20260731/sized.bin', size: 1024 })
    renderEditor()

    choose([file])

    await screen.findByText('1 KB')
  })
})
