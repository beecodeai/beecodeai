/**
 * 大文件上传队列（模块级 store，只存内存）。
 *
 * 入口：任务对话输入区选了 >10 MiB 的文件、确认后 enqueue。
 * 一次只传一个文件：同一 taskId 串行，不同 taskId 各自并行；排队项不提前 start。
 *
 * 传输合同（提案 §6.5）：
 * - start 只做一次：建空文件 + 落 workfile 行，返回 ref；
 * - 8 MiB 顺序分片，offset 以 Server 返回的 receivedBytes 为准；
 * - 断网 / 超时 / 5xx / 电脑离线：start 重试 start、分片重试同一 offset，连续 5 分钟没成功转「已暂停」；
 * - 409 UploadOffsetMismatch：按 data.receivedBytes 重置偏移，立即重试，不提示；
 * - 空间不足 / 写盘失败 / 任务关闭 / 引用失效：调 cancel（删文件 + 删行）后进失败态，
 *   重试上传 = 重新 start 从 0 传。
 *
 * 完成：ready → 插入草稿（已挂载编辑器优先，否则写持久化草稿）→ 从 store 删除。
 * 正在发送时先留在 ready，等发送结束再插，避免被 clearDraft 清掉。
 */

import { toast } from 'sonner'
import { create } from 'zustand'
import type { SdkClient } from '@/lib/sdk/client.js'
import { SdkError } from '@/lib/sdk/errors.js'
import { WORKFILE_UPLOAD_CHUNK_BYTES } from '@/lib/sdk/modules/workfile.js'
import { sanitizeLinkText } from '@/utils/markdown-link-text'
import { getClient } from './agent-client.js'
import { fileSource, type UploadSource } from './large-file-source.js'
import { type TaskDraftStore, useTaskDraftStore } from './task-draft-store.js'

export { WORKFILE_UPLOAD_CHUNK_BYTES }

/** 连续失败超过这个时间就转「已暂停」，等用户点继续。 */
export const LARGE_FILE_UPLOAD_RETRY_WINDOW_MS = 5 * 60_000

/** 退避序列：1s → 2s → 4s → 8s → 15s，之后固定 15s。 */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000]

const FATAL_CODES = new Set([
  'TaskClosed',
  'WorkfileTargetMissing',
  'InsufficientStorage',
  'StorageWriteFailed',
  'ObjectNotFound',
  'WorkfileUnavailable',
  'WorkfileReferenceMismatch',
  'InvalidParams',
  'PermissionDenied',
  'InvalidDaemonResponse',
])

const RECOVERABLE_CODES = new Set([
  'NetworkError',
  'Timeout',
  'DaemonTimeout',
  'ComputerOffline',
  'UploadNameConflict',
  'UploadAborted',
  'HttpError',
])

export type LargeFileUploadStatus =
  | 'queued'
  | 'uploading'
  | 'retrying'
  | 'paused'
  | 'failed'
  | 'ready'

export interface LargeFileUploadError {
  code: string
  /** StorageWriteFailed 等错误的原始原因，只给抽屉详情用。 */
  cause?: string
}

export interface LargeFileUploadJob {
  id: string
  taskId: number
  /** 输入源：File 或 content://（流式读）。 */
  source: UploadSource
  filename: string
  size: number
  workfileRef?: string
  offset: number
  /** 读取源失败的次数：第一次可重试，第二次起判定为源文件不可读。 */
  readFailures?: number
  status: LargeFileUploadStatus
  error?: LargeFileUploadError
  controller?: AbortController
  draftStore?: TaskDraftStore
  /**
   * enqueue 时捕获的 SDK client。
   * 上传中切 Server/账号时，旧任务仍打旧 Server；新 Server 上同 id 的任务/文件不会被误写。
   */
  client?: SdkClient
}

/** 已挂载编辑器的插入器：返回 false 表示这次没插进去（节点已卸载），由草稿兜底。 */
export type LargeFileDraftInserter = (input: { ref: string; name: string }) => boolean

export interface LargeFileUploadState {
  jobs: Record<string, LargeFileUploadJob>
  /** 每个任务当前是否正在发送消息（完成项先不插草稿）。 */
  sendingTasks: Record<number, boolean>
  /** 当前用户正盯着哪个任务（决定失败 toast 是否打扰）；null = 不在任何任务页。 */
  visibleTaskId: number | null
  enqueue: (taskId: number, files: File[], draftStore?: TaskDraftStore) => void
  /** 直接入队已构造好的源（分享的 content:// 用这个，避免先整段读成 File）。 */
  enqueueSources: (taskId: number, sources: UploadSource[], draftStore?: TaskDraftStore) => void
  cancel: (jobId: string) => void
  resume: (jobId: string) => void
  retry: (jobId: string) => void
  flushCompleted: (taskId: number) => void
  markSending: (taskId: number, sending: boolean) => void
  setVisibleTask: (taskId: number | null) => void
}

interface UploadRuntime {
  cancelled: boolean
  jobController: AbortController
  requestController: AbortController | null
  retryIndex: number
  failureStartedAt: number | null
}

const runtimes = new Map<string, UploadRuntime>()
const activeByTask = new Map<number, string>()
const draftInserters = new Map<number, Set<LargeFileDraftInserter>>()
let nextJobId = 0

function getJob(jobId: string): LargeFileUploadJob | undefined {
  return useLargeFileUploadStore.getState().jobs[jobId]
}

function patchJob(jobId: string, patch: Partial<LargeFileUploadJob>): void {
  useLargeFileUploadStore.setState((state) => {
    const job = state.jobs[jobId]
    if (!job) return state
    return { jobs: { ...state.jobs, [jobId]: { ...job, ...patch } } }
  })
}

function removeJob(jobId: string): void {
  const job = getJob(jobId)
  job?.source.close()
  useLargeFileUploadStore.setState((state) => {
    if (!(jobId in state.jobs)) return state
    const jobs = { ...state.jobs }
    delete jobs[jobId]
    return { jobs }
  })
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code ? code : undefined
}

function errorStatus(error: unknown): number {
  if (!error || typeof error !== 'object') return 0
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' ? status : 0
}

function errorData(error: unknown): Record<string, unknown> | undefined {
  if (!error || typeof error !== 'object') return undefined
  const data = (error as { data?: unknown }).data
  return data && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : undefined
}

function errorCause(error: unknown): string | undefined {
  const cause = errorData(error)?.cause
  return typeof cause === 'string' && cause ? cause : undefined
}

function toUploadError(error: unknown): LargeFileUploadError {
  const code = errorCode(error) ?? 'UnknownError'
  const cause = errorCause(error)
  return cause ? { code, cause } : { code }
}

/** 抽屉里显示的原因：保留服务端/接入器的稳定错误码语义，不直接透出内部 message。 */
export function formatLargeFileUploadError(error: LargeFileUploadError | undefined): string {
  if (!error) return '上传失败，请重试'
  switch (error.code) {
    case 'TaskClosed':
      return '任务已关闭，不能再上传'
    case 'WorkfileTargetMissing':
      return '任务还没有执行者，先分配执行者'
    case 'ComputerOffline':
      return '电脑离线，等电脑上线后再上传'
    case 'InsufficientStorage':
      return '电脑可用空间不足'
    case 'StorageWriteFailed':
      return error.cause ? `保存到电脑失败（${error.cause}）` : '保存到电脑失败'
    case 'ObjectNotFound':
    case 'WorkfileUnavailable':
    case 'WorkfileReferenceMismatch':
      return '文件已失效，请重试上传'
    case 'ClientUnavailable':
      return '上传服务未就绪，请稍后重试'
    case 'SourceReadFailed':
      return '读取分享的文件失败，可以重试'
    case 'SourceGone':
      return '源文件已不可读，请重新分享'
    default:
      return '上传失败，请重试'
  }
}

function isReadOnly(error: unknown): boolean {
  return errorCode(error) === 'ReadOnlyAccount'
}

function isOffsetMismatch(error: unknown): boolean {
  return errorCode(error) === 'UploadOffsetMismatch'
}

function mismatchOffset(error: unknown): number | null {
  const received = errorData(error)?.receivedBytes
  return typeof received === 'number' && Number.isSafeInteger(received) && received >= 0
    ? received
    : null
}

function mapSourceError(error: unknown): unknown {
  // 读取源（content://）失败：统一标记，交给上面的分类逻辑决定可恢复/致命。
  // 原始错误挂在 data.cause，由 errorCause 统一取用（不经 UI 直出 message）。
  return new SdkError('读取分享的文件失败', 0, 'SourceReadFailed', { cause: errorCause(error) })
}

function isSourceReadError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code
  return code === 'SourceReadFailed' || code === 'SourceGone'
}

function isFatal(error: unknown): boolean {
  const code = errorCode(error)
  if (code && FATAL_CODES.has(code)) return true
  if (code && RECOVERABLE_CODES.has(code)) return false
  const status = errorStatus(error)
  // 网络断开（status 0）、超时（408）、5xx 都是可恢复的；其余 4xx 当作不可恢复。
  return !(status === 0 || status === 408 || status >= 500)
}

function notifyFailure(job: LargeFileUploadJob): void {
  // 用户就在这个任务页时卡片可见，不再弹 toast 打断。
  if (useLargeFileUploadStore.getState().visibleTaskId === job.taskId) return
  toast.error(`${job.filename} 上传失败`)
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

function releaseTask(taskId: number, jobId: string): void {
  if (activeByTask.get(taskId) !== jobId) return
  activeByTask.delete(taskId)
  pump(taskId)
}

function finishJob(jobId: string): void {
  const job = getJob(jobId)
  if (!job) return
  job.source.close()
  patchJob(jobId, {
    status: 'ready',
    offset: job.size,
    error: undefined,
    controller: undefined,
  })
  useLargeFileUploadStore.getState().flushCompleted(job.taskId)
}

async function cancelRemoteUpload(
  client: SdkClient | undefined,
  taskId: number,
  workfileRef: string,
): Promise<void> {
  if (!client) return
  try {
    await client.workfile.cancelUpload({ taskId, workfileRef })
  } catch (error) {
    // 接入器离线时删不掉文件，行仍会删；文件随任务目录清理。
    console.error('[large-file-upload] 取消上传失败', error)
  }
}

function failJob(jobId: string, error: unknown, options: { removeRemote: boolean }): void {
  const job = getJob(jobId)
  if (!job) return
  const workfileRef = job.workfileRef
  // 失败就释放输入流：卡片可能长期挂着，不能每条失败漏一个流（重试时会重新打开）。
  job.source.close()
  patchJob(jobId, {
    status: 'failed',
    error: toUploadError(error),
    controller: undefined,
    ...(options.removeRemote ? { workfileRef: undefined, offset: 0 } : {}),
  })
  notifyFailure(job)
  if (options.removeRemote && workfileRef) {
    void cancelRemoteUpload(job.client, job.taskId, workfileRef)
  }
}

async function waitForRetry(
  jobId: string,
  runtime: UploadRuntime,
  error: unknown,
): Promise<boolean> {
  const job = getJob(jobId)
  if (!job) return false
  const now = Date.now()
  if (runtime.failureStartedAt === null) runtime.failureStartedAt = now
  if (now - runtime.failureStartedAt >= LARGE_FILE_UPLOAD_RETRY_WINDOW_MS) {
    patchJob(jobId, {
      status: 'paused',
      error: toUploadError(error),
      controller: undefined,
    })
    return false
  }
  patchJob(jobId, { status: 'retrying', error: toUploadError(error) })
  const delay = RETRY_DELAYS_MS[Math.min(runtime.retryIndex, RETRY_DELAYS_MS.length - 1)]
  runtime.retryIndex += 1
  await sleep(delay, runtime.jobController.signal)
  if (runtime.cancelled) return false
  patchJob(jobId, { status: 'uploading' })
  return true
}

async function runJob(jobId: string, runtime: UploadRuntime): Promise<void> {
  let job = getJob(jobId)
  if (!job) return
  // 用 enqueue 时捕获的 client：上传期间切 Server/账号也不能把分片写到新 Server。
  const client = job.client
  if (!client) {
    failJob(jobId, { code: 'ClientUnavailable' }, { removeRemote: false })
    return
  }

  patchJob(jobId, { status: 'uploading', error: undefined })

  if (!job.workfileRef) {
    // start 失败还没有目标可清理：网络/超时按可恢复失败重试 start；
    // 只有目标类错误（任务关闭、无执行者、空间不足、只读）直接进失败态。
    for (;;) {
      try {
        const result = await client.workfile.startUpload({
          taskId: job.taskId,
          filename: job.filename,
        })
        if (runtime.cancelled) return
        patchJob(jobId, { workfileRef: result.workfileRef, offset: 0 })
        runtime.failureStartedAt = null
        runtime.retryIndex = 0
        break
      } catch (error) {
        if (runtime.cancelled) return
        if (isReadOnly(error)) {
          removeJob(jobId)
          return
        }
        if (isFatal(error)) {
          // 响应丢失最多留一个空文件，见提案已知缺口。
          failJob(jobId, error, { removeRemote: false })
          return
        }
        if (!(await waitForRetry(jobId, runtime, error))) return
      }
    }
  }

  for (;;) {
    job = getJob(jobId)
    if (!job || runtime.cancelled) return
    if (job.offset >= job.size) {
      finishJob(jobId)
      return
    }

    const offset = job.offset
    const end = Math.min(offset + WORKFILE_UPLOAD_CHUNK_BYTES, job.size)
    const requestController = new AbortController()
    runtime.requestController = requestController
    const forwardAbort = () => requestController.abort()
    runtime.jobController.signal.addEventListener('abort', forwardAbort, { once: true })

    try {
      let bytes: Uint8Array
      try {
        bytes = await job.source.read(offset, end - offset)
      } catch (error) {
        throw mapSourceError(error)
      }
      if (bytes.byteLength === 0 && offset < job.size) {
        // 流提前结束：大小与实际内容不一致，按不可恢复处理。
        throw new SdkError('源文件读取提前结束', 0, 'SourceGone')
      }
      const result = await client.workfile.uploadChunk({
        taskId: job.taskId,
        workfileRef: job.workfileRef ?? '',
        offset,
        chunk: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/octet-stream' }),
        signal: requestController.signal,
      })
      if (runtime.cancelled) return
      const received = Number(result.receivedBytes)
      if (!Number.isSafeInteger(received) || received < 0) {
        throw new SdkError('分片响应无效', 0, 'InvalidDaemonResponse')
      }
      if (received <= offset) {
        // 服务端没有前进（例如文件被截断后返回旧大小）：按可恢复失败退避，
        // 避免同一 offset 的紧循环把 CPU 与网络打满。
        throw new SdkError('分片没有前进', 0, 'NetworkError')
      }
      patchJob(jobId, { offset: received, status: 'uploading', error: undefined })
      runtime.failureStartedAt = null
      runtime.retryIndex = 0
      if (received >= job.size) {
        finishJob(jobId)
        return
      }
    } catch (error) {
      if (runtime.cancelled) return
      if (isReadOnly(error)) {
        removeJob(jobId)
        return
      }
      if (isSourceReadError(error)) {
        // 首次按可恢复（手动重试）；同一 job 再次读取失败升级为不可恢复。
        const attempts = (job.readFailures ?? 0) + 1
        patchJob(jobId, { readFailures: attempts })
        failJob(jobId, attempts > 1 ? { code: 'SourceGone' } : error, { removeRemote: false })
        return
      }
      if (isOffsetMismatch(error)) {
        const received = mismatchOffset(error)
        if (received === null || received === offset) {
          if (!(await waitForRetry(jobId, runtime, { code: 'NetworkError' }))) return
          continue
        }
        patchJob(jobId, { offset: Math.min(received, job.size) })
        continue
      }
      if (isFatal(error)) {
        failJob(jobId, error, { removeRemote: true })
        return
      }
      if (!(await waitForRetry(jobId, runtime, error))) return
    } finally {
      runtime.requestController = null
      runtime.jobController.signal.removeEventListener('abort', forwardAbort)
    }
  }
}

function startJobNow(jobId: string): void {
  const job = getJob(jobId)
  if (!job) return
  activeByTask.set(job.taskId, jobId)
  const runtime: UploadRuntime = {
    cancelled: false,
    jobController: new AbortController(),
    requestController: null,
    retryIndex: 0,
    failureStartedAt: null,
  }
  runtimes.set(jobId, runtime)
  patchJob(jobId, { controller: runtime.jobController })

  void runJob(jobId, runtime).then(
    () => {
      const current = getJob(jobId)
      runtimes.delete(jobId)
      // 已暂停时仍占住这个任务的队列（提案 §4.5：暂停时整个队列暂停）。
      if (current?.status === 'paused') return
      releaseTask(job.taskId, jobId)
    },
    (error) => {
      console.error('[large-file-upload] 上传循环异常', error)
      runtimes.delete(jobId)
      const current = getJob(jobId)
      if (current && !runtime.cancelled) {
        patchJob(jobId, { status: 'failed', error: toUploadError(error), controller: undefined })
        notifyFailure(current)
      }
      releaseTask(job.taskId, jobId)
    },
  )
}

function pump(taskId: number): void {
  if (activeByTask.has(taskId)) return
  const next = Object.values(useLargeFileUploadStore.getState().jobs).find(
    (job) => job.taskId === taskId && job.status === 'queued',
  )
  if (!next) return
  startJobNow(next.id)
}

function insertIntoDraft(job: LargeFileUploadJob): boolean {
  if (!job.workfileRef) return false
  const inserters = draftInserters.get(job.taskId)
  if (inserters) {
    for (const inserter of inserters) {
      try {
        if (inserter({ ref: job.workfileRef, name: job.filename })) return true
      } catch (error) {
        console.error('[large-file-upload] 插入编辑器失败', error)
      }
    }
  }
  const draftStore = job.draftStore ?? useTaskDraftStore
  const draft = draftStore.getState().getDraft(job.taskId)
  const link = `[${sanitizeLinkText(job.filename)}](${job.workfileRef})`
  const text = draft.text.trim() ? `${draft.text.replace(/\s+$/, '')}\n\n${link}` : link
  try {
    draftStore.getState().setDraft(job.taskId, text, draft.attachments)
    return true
  } catch (error) {
    console.error('[large-file-upload] 写入草稿失败', error)
    return false
  }
}

/** 编辑器挂载时登记：完成后直接插进正文末尾（不抢焦点）。 */
export function registerLargeFileDraftInserter(
  taskId: number,
  inserter: LargeFileDraftInserter,
): () => void {
  let set = draftInserters.get(taskId)
  if (!set) {
    set = new Set()
    draftInserters.set(taskId, set)
  }
  set.add(inserter)
  return () => {
    set.delete(inserter)
    if (set.size === 0) draftInserters.delete(taskId)
  }
}

export const useLargeFileUploadStore = create<LargeFileUploadState>()((set, get) => ({
  jobs: {},
  sendingTasks: {},
  visibleTaskId: null,

  enqueue: (taskId, files, draftStore) => {
    get().enqueueSources(taskId, files.map(fileSource), draftStore)
  },
  enqueueSources: (taskId, sources, draftStore) => {
    if (sources.length === 0) return
    // 捕获入队时的 client：之后切 Server/账号不影响这批文件的目标。
    const client = getClient()
    const additions: Record<string, LargeFileUploadJob> = {}
    for (const source of sources) {
      const id = 'large-file-' + nextJobId++
      additions[id] = {
        id,
        taskId,
        source,
        filename: source.name,
        size: source.size,
        offset: 0,
        status: 'queued',
        ...(client ? { client } : {}),
        ...(draftStore ? { draftStore } : {}),
      }
    }
    set((state) => ({ jobs: { ...state.jobs, ...additions } }))
    pump(taskId)
  },

  cancel: (jobId) => {
    const job = get().jobs[jobId]
    if (!job) return
    const runtime = runtimes.get(jobId)
    if (runtime) {
      runtime.cancelled = true
      runtime.requestController?.abort()
      runtime.jobController.abort()
      runtimes.delete(jobId)
    }
    removeJob(jobId)
    releaseTask(job.taskId, jobId)
    if (job.workfileRef) void cancelRemoteUpload(job.client, job.taskId, job.workfileRef)
  },

  resume: (jobId) => {
    const job = get().jobs[jobId]
    if (job?.status !== 'paused') return
    const activeJobId = activeByTask.get(job.taskId)
    if (activeJobId && activeJobId !== jobId) {
      patchJob(jobId, { status: 'queued', error: undefined })
      pump(job.taskId)
      return
    }
    patchJob(jobId, { status: 'uploading', error: undefined })
    startJobNow(jobId)
  },

  retry: (jobId) => {
    const job = get().jobs[jobId]
    if (job?.status !== 'failed') return
    // 正常 job 在 enqueue 时已经捕获 client；只有入队时 SDK 尚未就绪才补一次。
    const client = job.client ?? getClient() ?? undefined
    job.source.close()
    patchJob(jobId, {
      status: 'queued',
      error: undefined,
      offset: 0,
      // 保留 readFailures：重试后仍读不出来就判定源文件不可读，不再无限重试。
      workfileRef: undefined,
      controller: undefined,
      ...(client ? { client } : {}),
    })
    pump(job.taskId)
  },

  flushCompleted: (taskId) => {
    const state = get()
    if (state.sendingTasks[taskId]) return
    const ready = Object.values(state.jobs).filter(
      (job) => job.taskId === taskId && job.status === 'ready',
    )
    if (ready.length === 0) return
    const inserted = new Set<string>()
    for (const job of ready) {
      if (insertIntoDraft(job)) inserted.add(job.id)
    }
    if (inserted.size === 0) return
    set((current) => {
      const jobs = { ...current.jobs }
      for (const jobId of inserted) delete jobs[jobId]
      return { jobs }
    })
  },

  markSending: (taskId, sending) => {
    set((state) => ({ sendingTasks: { ...state.sendingTasks, [taskId]: sending } }))
    if (!sending) get().flushCompleted(taskId)
  },

  setVisibleTask: (taskId) => set({ visibleTaskId: taskId }),
}))
