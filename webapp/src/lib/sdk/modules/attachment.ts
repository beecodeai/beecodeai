import type { HttpClient } from '../http-transport.js'

export type AttachmentStatus = 'pending' | 'ready' | 'failed'
export interface Attachment {
  id: string
  taskId: string
  ownerKind: string
  ownerId: string | null
  filename: string
  mediaType: string
  sizeBytes: number
  contentRef: string
  status: AttachmentStatus
  createdAt: number
  updatedAt: number
}

const CANONICAL_REF = /^attachment:\/\/([A-Za-z0-9][A-Za-z0-9._:-]*)$/

export function parseAttachmentRef(contentRef: string): string {
  const match = CANONICAL_REF.exec(contentRef)
  if (!match) throw new Error('Invalid canonical Attachment contentRef')
  return match[1]
}

function validateAttachment(value: Attachment): Attachment {
  if (parseAttachmentRef(value.contentRef) !== value.id) {
    throw new Error('Attachment contentRef does not match id')
  }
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

  async get(contentRef: string): Promise<Attachment> {
    return validateAttachment(
      await this.#http.post<Attachment>('attachment/get', { id: parseAttachmentRef(contentRef) }),
    )
  }

  downloadUrl(contentRef: string, filename?: string, download = false): string {
    const query = new URLSearchParams({ id: parseAttachmentRef(contentRef) })
    if (filename) query.set('name', filename)
    if (download) query.set('download', '1')
    return this.#http.url('attachment/download', query)
  }

  read(contentRef: string, signal?: AbortSignal): Promise<Response> {
    return this.#http.request('attachment/download', { id: parseAttachmentRef(contentRef) }, signal)
  }
}
