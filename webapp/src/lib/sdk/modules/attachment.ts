import type { HttpClient } from '../http-transport.js'

export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024

export function attachmentTooLargeMessage(): string {
  return '附件超过 25 MiB 上限'
}

export interface Attachment {
  id: string
  attachmentRef: string
  filename: string
  mediaType: string
  sizeBytes: number
  isTemporaryCredential?: true
  contentDeletedAt?: number | null
}

const CANONICAL_REF =
  /^mention:\/\/attachment\/(\d{8}\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[A-Za-z0-9]{1,10})$/i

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
    isTemporaryCredential?: boolean
  }): Promise<Attachment> {
    if (params.file.size > ATTACHMENT_MAX_BYTES) throw new Error(attachmentTooLargeMessage())
    const form = new FormData()
    if (params.taskId) form.append('taskId', String(params.taskId))
    if (params.isTemporaryCredential) form.append('isTemporaryCredential', 'true')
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

  /** 只清除临时凭证附件的内容（保留元数据），用于「上传后未提交」的清理。 */
  async deleteTemporaryContent(attachmentId: string): Promise<void> {
    await this.#http.post('attachment/deleteTemporaryContent', { id: attachmentId })
  }

  downloadUrl(attachmentRef: string): string {
    return this.#http.url(`attachment/${parseAttachmentRef(attachmentRef)}`)
  }

  read(attachmentRef: string, signal?: AbortSignal): Promise<Response> {
    return this.#http.request(
      `attachment/${parseAttachmentRef(attachmentRef)}`,
      new URLSearchParams(),
      signal,
    )
  }
}
