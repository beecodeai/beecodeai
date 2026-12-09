import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors.js'
import {
  formatLargeFileUploadError,
  registerLargeFileDraftInserter,
  useLargeFileUploadStore,
} from '@/services/large-file-upload-store.js'
import type { TaskDraftStore } from '@/services/task-draft-store.js'

const mocks = vi.hoisted(() => ({
  startUpload: vi.fn(),
  cancelUpload: vi.fn(),
  uploadChunk: vi.fn(),
  toastError: vi.fn(),
  /** 模拟切换 Server/账号：全局 getClient 返回新的 client */
  clientState: { current: null as unknown },
}))

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => mocks.clientState.current,
}))

vi.mock('sonner', () => ({ toast: { error: mocks.toastError } }))

const REF = 'mention://workfile/1/1.bin'

function file(name: string, size: number): File {
  const value = new File(['payload'], name)
  Object.defineProperty(value, 'size', { value: size })
  return value
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function fakeDraftStore(initialText = '') {
  let text = initialText
  const getDraft = vi.fn(() => ({ text, attachments: [], agentChanges: [] }))
  const setDraft = vi.fn((_taskId: number, next: string) => {
    text = next
  })
  const store = {
    getState: () => ({ getDraft, setDraft }),
  } as unknown as TaskDraftStore
  return { store, getDraft, setDraft, text: () => text }
}

const cleanups: Array<() => void> = []

function registerInserter(
  taskId: number,
  inserter: Parameters<typeof registerLargeFileDraftInserter>[1],
) {
  cleanups.push(registerLargeFileDraftInserter(taskId, inserter))
}

function resetStore() {
  const state = useLargeFileUploadStore.getState()
  for (const job of Object.values(state.jobs)) state.cancel(job.id)
  useLargeFileUploadStore.setState({ jobs: {}, sendingTasks: {}, visibleTaskId: null })
  for (const cleanup of cleanups.splice(0)) cleanup()
}

function jobs() {
  return Object.values(useLargeFileUploadStore.getState().jobs)
}

function enqueue(size = 10, name = 'backup.bin', draftStore?: TaskDraftStore) {
  useLargeFileUploadStore.getState().enqueue(1, [file(name, size)], draftStore)
}

beforeEach(() => {
  resetStore()
  vi.clearAllMocks()
  mocks.clientState.current = {
    workfile: {
      startUpload: mocks.startUpload,
      cancelUpload: mocks.cancelUpload,
      uploadChunk: mocks.uploadChunk,
    },
  }
  mocks.cancelUpload.mockResolvedValue(undefined)
  mocks.startUpload.mockResolvedValue({ workfileRef: REF })
  mocks.uploadChunk.mockResolvedValue({ receivedBytes: 10 })
})

afterEach(() => {
  vi.useRealTimers()
  resetStore()
})

describe('大文件上传队列', () => {
  it('读取失败进入失败态时关闭输入流，重试后重新打开', async () => {
    let reads = 0
    const source = {
      name: 'flaky.bin',
      size: 10,
      read: async (_offset: number, length: number) => {
        reads += 1
        if (reads === 1) throw new Error('boom')
        return new Uint8Array(length)
      },
      close: vi.fn(),
    }
    registerInserter(1, () => true)
    useLargeFileUploadStore.getState().enqueueSources(1, [source])

    await vi.waitFor(() => expect(jobs()[0]?.status).toBe('failed'))
    expect(source.close).toHaveBeenCalled()

    source.close.mockClear()
    useLargeFileUploadStore.getState().retry(jobs()[0]!.id)
    await vi.waitFor(() => expect(jobs()).toEqual([]))
    expect(source.close).toHaveBeenCalled()
  })

  it('按 source 顺序读分片：先读 0，再读 offset', async () => {
    mocks.uploadChunk
      .mockResolvedValueOnce({ receivedBytes: 8 })
      .mockResolvedValueOnce({ receivedBytes: 10 })
    const reads: number[] = []
    const source = {
      name: 'streamed.bin',
      size: 10,
      read: async (offset: number, length: number) => {
        reads.push(offset)
        return new Uint8Array(length)
      },
      close: vi.fn(),
    }
    useLargeFileUploadStore.getState().enqueueSources(1, [source])
    await vi.waitFor(() => expect(source.close).toHaveBeenCalled())
    expect(reads).toEqual([0, 8])
    expect(jobs()).toEqual([])
  })

  it('读取源失败第一次进失败态可重试，重试后仍失败升级为源不可读', async () => {
    const source = {
      name: 'gone.bin',
      size: 10,
      read: vi.fn(async () => {
        throw new Error('read failed')
      }),
      close: vi.fn(),
    }
    const draft = fakeDraftStore()
    registerInserter(1, () => true)
    useLargeFileUploadStore.getState().enqueueSources(1, [source], draft.store as TaskDraftStore)

    await vi.waitFor(() => expect(jobs()[0]?.status).toBe('failed'))
    expect(jobs()[0]?.error?.code).toBe('SourceReadFailed')

    // 重试后再次读取失败：升级为 SourceGone
    useLargeFileUploadStore.getState().retry(jobs()[0]!.id)
    await vi.waitFor(() => expect(jobs()[0]?.error?.code).toBe('SourceGone'))
    expect(mocks.cancelUpload).not.toHaveBeenCalled()
  })

  it('同一任务一次只传一个：第二个文件等第一个完成', async () => {
    const gate = deferred<void>()
    mocks.startUpload
      .mockResolvedValueOnce({ workfileRef: REF })
      .mockResolvedValueOnce({ workfileRef: 'mention://workfile/1/2.bin' })
    mocks.uploadChunk
      .mockImplementationOnce(async () => {
        await gate.promise
        return { receivedBytes: 10 }
      })
      .mockResolvedValueOnce({ receivedBytes: 5 })

    const inserted: string[] = []
    registerInserter(1, ({ name }) => {
      inserted.push(name)
      return true
    })
    useLargeFileUploadStore.getState().enqueue(1, [file('a.bin', 10), file('b.bin', 5)])

    await vi.waitFor(() => expect(mocks.uploadChunk).toHaveBeenCalledTimes(1))
    expect(mocks.startUpload).toHaveBeenCalledTimes(1)
    expect(jobs().map((job) => job.status)).toEqual(['uploading', 'queued'])

    gate.resolve()
    await vi.waitFor(() => expect(inserted).toEqual(['a.bin', 'b.bin']))
    expect(mocks.startUpload).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ filename: 'b.bin' }),
    )
    expect(jobs()).toEqual([])
  })

  it('enqueue 时捕获 client：切换 Server/账号后排队文件仍打原 client', async () => {
    const gate = deferred<void>()
    mocks.startUpload
      .mockResolvedValueOnce({ workfileRef: REF })
      .mockResolvedValueOnce({ workfileRef: 'mention://workfile/1/2.bin' })
    mocks.uploadChunk
      .mockImplementationOnce(async () => {
        await gate.promise
        return { receivedBytes: 10 }
      })
      .mockResolvedValueOnce({ receivedBytes: 5 })
    registerInserter(1, () => true)

    useLargeFileUploadStore.getState().enqueue(1, [file('a.bin', 10), file('b.bin', 5)])
    await vi.waitFor(() => expect(mocks.uploadChunk).toHaveBeenCalledTimes(1))

    // 模拟用户在第一份文件传完前切 Server/账号。
    const nextStart = vi.fn().mockResolvedValue({ workfileRef: 'mention://workfile/9/9.bin' })
    const nextChunk = vi.fn().mockResolvedValue({ receivedBytes: 5 })
    mocks.clientState.current = {
      workfile: {
        startUpload: nextStart,
        uploadChunk: nextChunk,
        cancelUpload: vi.fn(),
      },
    }

    gate.resolve()
    await vi.waitFor(() => expect(mocks.startUpload).toHaveBeenCalledTimes(2))
    expect(nextStart).not.toHaveBeenCalled()
    expect(nextChunk).not.toHaveBeenCalled()
  })

  it('不同任务各自并行，互不阻塞', async () => {
    mocks.uploadChunk.mockImplementation(() => new Promise(() => undefined))
    registerInserter(1, () => true)

    useLargeFileUploadStore.getState().enqueue(1, [file('a.bin', 10)])
    useLargeFileUploadStore.getState().enqueue(2, [file('b.bin', 10)])

    await vi.waitFor(() => expect(mocks.startUpload).toHaveBeenCalledTimes(2))
    expect(jobs().map((job) => job.status)).toEqual(['uploading', 'uploading'])
  })

  it('409 时按 receivedBytes 重置偏移立即重试，不提示', async () => {
    mocks.uploadChunk
      .mockRejectedValueOnce(
        new SdkError('偏移不一致', 409, 'UploadOffsetMismatch', { receivedBytes: 4 }),
      )
      .mockResolvedValueOnce({ receivedBytes: 10 })
    const inserter = vi.fn(() => true)
    registerInserter(1, inserter)

    enqueue(10)
    await vi.waitFor(() => expect(inserter).toHaveBeenCalledOnce())

    expect(mocks.uploadChunk.mock.calls.map(([params]) => params.offset)).toEqual([0, 4])
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(jobs()).toEqual([])
  })

  it('可恢复失败按退避重试，连续 5 分钟没成功转已暂停；继续后不重新 start', async () => {
    vi.useFakeTimers()
    mocks.uploadChunk.mockRejectedValue(new SdkError('断网', 0, 'NetworkError'))
    const inserter = vi.fn(() => true)
    registerInserter(1, inserter)

    enqueue(10)
    await vi.advanceTimersByTimeAsync(0)
    expect(mocks.uploadChunk).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(5 * 60_000)
    const paused = jobs()[0]
    expect(paused?.status).toBe('paused')
    expect(mocks.uploadChunk.mock.calls.length).toBeGreaterThan(5)
    expect(mocks.startUpload).toHaveBeenCalledTimes(1)

    mocks.uploadChunk.mockResolvedValueOnce({ receivedBytes: 10 })
    useLargeFileUploadStore.getState().resume(paused?.id ?? '')
    await vi.advanceTimersByTimeAsync(0)
    await vi.waitFor(() => expect(inserter).toHaveBeenCalledOnce())
    expect(mocks.startUpload).toHaveBeenCalledTimes(1)
  })

  it('start 的网络失败按退避重试，不直接进失败态', async () => {
    vi.useFakeTimers()
    mocks.startUpload
      .mockRejectedValueOnce(new SdkError('断网', 0, 'NetworkError'))
      .mockResolvedValueOnce({ workfileRef: REF })
    mocks.uploadChunk.mockResolvedValue({ receivedBytes: 10 })
    const inserter = vi.fn(() => true)
    registerInserter(1, inserter)

    enqueue(10)
    await vi.advanceTimersByTimeAsync(0)
    expect(jobs()[0]?.status).toBe('retrying')
    expect(mocks.startUpload).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1_000)
    await vi.waitFor(() => expect(inserter).toHaveBeenCalledOnce())
    expect(mocks.startUpload).toHaveBeenCalledTimes(2)
    expect(jobs()).toEqual([])
  })

  it('start 的目标类错误不重试，直接进失败态', async () => {
    mocks.startUpload.mockRejectedValue(new SdkError('任务已关闭', 400, 'TaskClosed'))

    enqueue(10)
    await vi.waitFor(() => expect(jobs()[0]?.status).toBe('failed'))

    expect(mocks.startUpload).toHaveBeenCalledTimes(1)
    expect(formatLargeFileUploadError(jobs()[0]?.error)).toBe('任务已关闭，不能再上传')
  })

  it('空间不足：不重试，调 cancel 清理文件和行，卡片进失败态', async () => {
    mocks.uploadChunk.mockRejectedValue(new SdkError('磁盘满', 507, 'InsufficientStorage'))

    enqueue(10)
    await vi.waitFor(() => expect(jobs()[0]?.status).toBe('failed'))

    expect(mocks.uploadChunk).toHaveBeenCalledTimes(1)
    expect(mocks.cancelUpload).toHaveBeenCalledWith({ taskId: 1, workfileRef: REF })
    expect(jobs()[0]?.workfileRef).toBeUndefined()
    expect(jobs()[0]?.offset).toBe(0)
    expect(formatLargeFileUploadError(jobs()[0]?.error)).toBe('电脑可用空间不足')
    // 用户不在这个任务页才 toast
    expect(mocks.toastError).toHaveBeenCalledOnce()
  })

  it('写盘失败保留原始 cause；卡片可见时不重复 toast', async () => {
    useLargeFileUploadStore.getState().setVisibleTask(1)
    mocks.uploadChunk.mockRejectedValue(
      new SdkError('保存失败', 500, 'StorageWriteFailed', { cause: 'EIO' }),
    )

    enqueue(10)
    await vi.waitFor(() => expect(jobs()[0]?.status).toBe('failed'))

    expect(jobs()[0]?.error).toEqual({ code: 'StorageWriteFailed', cause: 'EIO' })
    expect(formatLargeFileUploadError(jobs()[0]?.error)).toBe('保存到电脑失败（EIO）')
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(mocks.cancelUpload).toHaveBeenCalledOnce()
  })

  it('完成后优先用已挂载编辑器的插入器，并从 store 删除', async () => {
    const inserter = vi.fn(() => true)
    registerInserter(1, inserter)

    enqueue(10)
    await vi.waitFor(() => expect(inserter).toHaveBeenCalledWith({ ref: REF, name: 'backup.bin' }))
    expect(jobs()).toEqual([])
  })

  it('没有插入器时把引用追加到持久化草稿末尾', async () => {
    const draft = fakeDraftStore('先解压')

    enqueue(10, 'backup.bin', draft.store)
    await vi.waitFor(() => expect(draft.setDraft).toHaveBeenCalledOnce())

    expect(draft.setDraft).toHaveBeenCalledWith(1, `先解压\n\n[backup.bin](${REF})`, [])
    expect(jobs()).toEqual([])
  })

  it('正在发送时先留在 ready，发送结束后再插入', async () => {
    const draft = fakeDraftStore()
    useLargeFileUploadStore.getState().markSending(1, true)

    enqueue(10, 'backup.bin', draft.store)
    await vi.waitFor(() => expect(jobs()[0]?.status).toBe('ready'))
    expect(draft.setDraft).not.toHaveBeenCalled()
    expect(jobs()).toHaveLength(1)

    useLargeFileUploadStore.getState().markSending(1, false)
    await vi.waitFor(() => expect(draft.setDraft).toHaveBeenCalledOnce())
    expect(draft.setDraft).toHaveBeenCalledWith(1, `[backup.bin](${REF})`, [])
    expect(jobs()).toEqual([])
  })

  it('取消：中止当前片、调 cancel 删文件和行、卡片移除', async () => {
    mocks.uploadChunk.mockImplementation(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new SdkError('取消', 0, 'Aborted')))
        }),
    )

    enqueue(10)
    await vi.waitFor(() => expect(mocks.uploadChunk).toHaveBeenCalledOnce())
    const jobId = jobs()[0]?.id ?? ''
    useLargeFileUploadStore.getState().cancel(jobId)

    expect(jobs()).toEqual([])
    expect(mocks.cancelUpload).toHaveBeenCalledWith({ taskId: 1, workfileRef: REF })
  })
})
