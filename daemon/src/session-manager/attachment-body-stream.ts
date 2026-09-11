import { ResourceMaterializationError } from './resource-materialization'

export interface DownloadedAttachment {
  body: ReadableStream<Uint8Array>
  contentLength?: number
  mediaType: string
  filename: string
  isTemporaryCredential?: boolean
}

export function attachmentAbortError(): DOMException {
  return new DOMException('Attachment materialization aborted', 'AbortError')
}

export function throwAttachmentSignalReason(signal: AbortSignal): never {
  if (signal.reason instanceof ResourceMaterializationError) throw signal.reason
  throw attachmentAbortError()
}

export async function* readAttachmentBody(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  sourceFailed: () => void,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  const abort = () => void reader.cancel(signal.reason).catch(() => undefined)
  signal.addEventListener('abort', abort, { once: true })
  let complete = false
  try {
    while (true) {
      let result: Awaited<ReturnType<typeof reader.read>>
      try {
        result = await reader.read()
      } catch (error) {
        sourceFailed()
        throw error
      }
      if (result.done) {
        complete = true
        return
      }
      yield result.value
    }
  } finally {
    signal.removeEventListener('abort', abort)
    if (!complete) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
