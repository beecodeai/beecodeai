import type { HttpClient } from '../http-transport.js'

export type AttachmentStatus = 'pending' | 'ready' | 'failed'

export interface Attachment {
  id: string
  task_id: string
  owner_kind: string
  owner_id: string | null
  filename: string
  media_type: string
  size_bytes: number
  content_ref: string
  status: AttachmentStatus
  created_at: number
  updated_at: number
}

export class AttachmentModule {
  readonly #http: HttpClient
  constructor(http: HttpClient) {
    this.#http = http
  }

  upload(params: {
    task_id: string
    file: File
    onProgress?: (loaded: number, total: number) => void
  }): Promise<Attachment> {
    const form = new FormData()
    form.append('task_id', params.task_id)
    form.append('file', params.file)
    return params.onProgress
      ? this.#http.postFormWithProgress<Attachment>('attachment/upload', form, params.onProgress)
      : this.#http.postForm<Attachment>('attachment/upload', form, 600_000)
  }
}
