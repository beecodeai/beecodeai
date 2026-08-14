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

export interface DownloadedAttachment {
  blob: Blob
  filename: string
  mediaType: string
  sizeBytes: number
}

const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024
const ATTACHMENT_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const ATTACHMENT_MEDIA_TYPE = /^[-+.A-Za-z0-9]+\/[-+.A-Za-z0-9]+$/
const CANONICAL_LENGTH = /^(?:0|[1-9][0-9]*)$/

function invalidAttachmentResponse(): Error {
  return new Error('Invalid Attachment response')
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

  downloadEndpoint(): string {
    return this.#http.url('attachment/download')
  }

  async read(
    taskId: string,
    attachmentRef: string,
    signal?: AbortSignal,
  ): Promise<DownloadedAttachment> {
    parseAttachmentRef(attachmentRef)
    const response = await this.#http.request(
      'attachment/download',
      { taskId, attachmentRef },
      signal,
    )
    const contentType = response.headers.get('content-type') ?? ''
    const rawLength = response.headers.get('content-length') ?? ''
    const filename = response.headers.get('x-attachment-filename') ?? ''
    const mediaType = response.headers.get('x-attachment-media-type') ?? ''
    const sizeBytes = CANONICAL_LENGTH.test(rawLength) ? Number(rawLength) : Number.NaN
    if (
      contentType.toLowerCase() !== 'application/octet-stream' ||
      !ATTACHMENT_FILENAME.test(filename) ||
      !ATTACHMENT_MEDIA_TYPE.test(mediaType) ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 0 ||
      sizeBytes > MAX_ATTACHMENT_BYTES
    ) {
      await response.body?.cancel().catch(() => undefined)
      throw invalidAttachmentResponse()
    }
    const bytes = await response.arrayBuffer()
    if (bytes.byteLength !== sizeBytes) throw invalidAttachmentResponse()
    return {
      blob: new Blob([bytes], { type: mediaType }),
      filename,
      mediaType,
      sizeBytes,
    }
  }
}
