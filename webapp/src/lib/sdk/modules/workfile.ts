import type { HttpClient } from '../http-transport.js'

const CANONICAL_REF = /^mention:\/\/workfile\/([1-9]\d*\/[1-9]\d*\.[a-z0-9]{1,10})$/

/** 大文件分片大小：8 MiB，Server 与接入器的请求体上限是 10 MiB。 */
export const WORKFILE_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024

/** 单片从浏览器发出后等服务器/接入器写完（含 fsync）的上限。 */
export const WORKFILE_UPLOAD_CHUNK_TIMEOUT_MS = 180_000

export function parseWorkfileRef(contentRef: string): string {
  const ref = CANONICAL_REF.exec(contentRef)?.[1]
  if (!ref) throw new Error('Invalid canonical Workfile contentRef')
  return ref
}

export interface WorkfileUploadStartResult {
  workfileRef: string
}

export class WorkfileModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  read(workfileRef: string, signal?: AbortSignal): Promise<Response> {
    return this.#http.request(
      `workfile/${parseWorkfileRef(workfileRef)}`,
      new URLSearchParams(),
      signal,
    )
  }

  /**
   * 大文件上传第一步：确定目标电脑、创建空文件并落一行 workfile。
   * 返回的 ref 形如 mention://workfile/<computerId>/<id>.<ext>。
   */
  async startUpload(params: {
    taskId: number
    filename: string
    totalBytes: number
  }): Promise<WorkfileUploadStartResult> {
    const result = await this.#http.post<WorkfileUploadStartResult>('workfile/upload/start', params)
    parseWorkfileRef(result.workfileRef)
    return result
  }

  /** 取消这次上传：接入器删文件（best effort）后 Server 删行；幂等。 */
  async cancelUpload(params: { taskId: number; workfileRef: string }): Promise<void> {
    parseWorkfileRef(params.workfileRef)
    await this.#http.post('workfile/upload/cancel', params)
  }

  /**
   * 追加一片原始字节。offset 是已确认（已 fsync）的字节数；
   * Server 返回新的 receivedBytes。offset 与文件大小不一致时 409，
   * data.receivedBytes 是实际大小，由调用方重置偏移后重试。
   */
  async uploadChunk(params: {
    taskId: number
    workfileRef: string
    offset: number
    totalBytes: number
    chunk: Blob
    signal?: AbortSignal
    onProgress?: (loaded: number, total: number) => void
  }): Promise<{ receivedBytes: number }> {
    const query = new URLSearchParams({
      taskId: String(params.taskId),
      workfileRef: parseWorkfileRef(params.workfileRef),
      offset: String(params.offset),
      totalBytes: String(params.totalBytes),
    })
    return this.#http.postBytesWithProgress<{ receivedBytes: number }>(
      'workfile/upload/chunk',
      query,
      params.chunk,
      {
        ...(params.onProgress ? { onProgress: params.onProgress } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
        timeoutMs: WORKFILE_UPLOAD_CHUNK_TIMEOUT_MS,
      },
    )
  }
}
