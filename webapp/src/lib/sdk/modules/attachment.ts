import type { HttpClient } from '../http-transport.js'

/** 长期附件上传上限：更大的文件走任务电脑上的工作区文件。 */
export const ATTACHMENT_UPLOAD_MAX_BYTES = 10 * 1024 * 1024

export function attachmentTooLargeMessage(): string {
  return '附件超过 10 MiB 上限'
}

export interface Attachment {
  id: string
  attachmentRef: string
  filename: string
  mediaType: string
  sizeBytes: number
  createdAt: number
}

const CANONICAL_REF = /^mention:\/\/attachment\/(\d+\.[A-Za-z0-9]{1,10})$/

export function parseAttachmentRef(contentRef: string): string {
  const ref = CANONICAL_REF.exec(contentRef)?.[1]
  if (!ref) throw new Error('Invalid canonical Attachment contentRef')
  return ref
}

function validateAttachment(value: Attachment): Attachment {
  parseAttachmentRef(value.attachmentRef)
  return value
}

export class AttachmentModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  async upload(params: {
    taskId?: number
    file: File
    onProgress?: (loaded: number, total: number) => void
    signal?: AbortSignal
  }): Promise<Attachment> {
    if (params.file.size > ATTACHMENT_UPLOAD_MAX_BYTES) throw new Error(attachmentTooLargeMessage())
    const form = new FormData()
    if (params.taskId) form.append('taskId', String(params.taskId))
    form.append('file', params.file)
    const result = params.onProgress
      ? await this.#http.postFormWithProgress<Attachment>(
          'attachment/upload',
          form,
          params.onProgress,
          params.signal,
        )
      : await this.#http.postForm<Attachment>('attachment/upload', form, 600_000, params.signal)
    return validateAttachment(result)
  }

  async get(attachmentId: string): Promise<Attachment> {
    return validateAttachment(
      await this.#http.post<Attachment>('attachment/get', { id: attachmentId }),
    )
  }

  read(attachmentRef: string, signal?: AbortSignal): Promise<Response> {
    return this.#http.request(
      `attachment/${parseAttachmentRef(attachmentRef)}`,
      new URLSearchParams(),
      signal,
    )
  }
}
