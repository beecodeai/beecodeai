import type { HttpClient } from '../http-transport.js'

export interface Attachment {
  id: string
  attachmentRef: string
  filename: string
  mediaType: string
  sizeBytes: number
}

const CANONICAL_REF = /^attachment:\/\/([A-Za-z0-9][A-Za-z0-9._/-]*)$/

export function parseAttachmentRef(contentRef: string): string {
  const match = CANONICAL_REF.exec(contentRef)
  const ref = match?.[1]
  if (!ref || ref.split('/').some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error('Invalid canonical Attachment contentRef')
  }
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
    taskId: string
    file: File
    onProgress?: (loaded: number, total: number) => void
  }): Promise<Attachment> {
    const form = new FormData()
    form.append('taskId', params.taskId)
    form.append('filename', params.file.name)
    form.append('mediaType', params.file.type || 'application/octet-stream')
    form.append('file', params.file)
    const result = params.onProgress
      ? await this.#http.postFormWithProgress<Attachment>(
          'attachment/upload',
          form,
          params.onProgress,
        )
      : await this.#http.postForm<Attachment>('attachment/upload', form, 600_000)
    return validateAttachment(result)
  }

  async get(attachmentId: string): Promise<Attachment> {
    return validateAttachment(
      await this.#http.post<Attachment>('attachment/get', { id: attachmentId }),
    )
  }

  downloadUrl(attachmentRef: string): string {
    parseAttachmentRef(attachmentRef)
    return this.#http.url('attachment/download', new URLSearchParams({ ref: attachmentRef }))
  }

  read(attachmentRef: string, signal?: AbortSignal): Promise<Response> {
    parseAttachmentRef(attachmentRef)
    return this.#http.request(
      'attachment/download',
      new URLSearchParams({ ref: attachmentRef }),
      signal,
    )
  }
}
