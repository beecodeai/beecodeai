/**
 * 附件 HTTP 传输的共享实现。
 *
 * 上传走 Server 的 /api/attachment/upload（multipart），身份来自当前 session context；
 * 返回 Server 的附件元数据（attachmentRef/filename/mediaType/...）。
 * 下载侧的错误解析与上传共用同一份错误信封。
 */

import { openAsBlob } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import {
  ATTACHMENT_UPLOAD_MAX_BYTES,
  attachmentUploadTooLargeMessage,
} from '../attachment-limits.js'
import {
  type AttachmentFetchResponse,
  type CliCommandServices,
  cliError,
  invalidParams,
} from './runtime-services'

export class AttachmentResponseError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    readonly maxBytes?: number,
    readonly data?: unknown,
  ) {
    super(message)
  }
}

export async function parseAttachmentError(
  response: AttachmentFetchResponse,
  tooLargeMessage: string,
): Promise<AttachmentResponseError> {
  const fallback = `HTTP ${response.status}`
  const value = await response.json().catch(() => null)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return new AttachmentResponseError(fallback, 'HttpError', response.status)
  }
  const detail = value as Record<string, unknown>
  const code = typeof detail.code === 'string' ? detail.code : 'HttpError'
  return new AttachmentResponseError(
    code === 'PayloadTooLarge'
      ? tooLargeMessage
      : typeof detail.message === 'string'
        ? detail.message
        : fallback,
    code,
    response.status,
    typeof detail.maxBytes === 'number' ? detail.maxBytes : undefined,
    detail.data,
  )
}

/**
 * 校验可上传的本地文件：必须存在、是常规文件、不超过上传上限。
 *
 * 不存在时抛回 stat 的原始错误（调用方靠它拿到真实路径与 errno），
 * `attachment upload` 与 `comment create --attach` 共用这一套报错，不各写一份。
 */
export async function assertUploadableAttachment(filePath: string): Promise<void> {
  const fileStat = await stat(filePath)
  if (!fileStat.isFile()) throw invalidParams('附件必须是常规文件')
  if (fileStat.size > ATTACHMENT_UPLOAD_MAX_BYTES)
    throw cliError('PayloadTooLarge', attachmentUploadTooLargeMessage())
}

/** 上传本地文件到目标任务；返回 Server 的附件元数据。 */
export async function uploadAttachment(
  filePath: string,
  services: CliCommandServices,
  taskId: number | undefined,
): Promise<Record<string, unknown>> {
  await assertUploadableAttachment(filePath)
  const fileName = basename(filePath)
  const form = new FormData()
  if (taskId !== undefined) form.set('taskId', String(taskId))
  // Bun 的 openAsBlob 返回 File，FormData.set 的第三个参数会被忽略，上传名会变成路径；
  // 用 File 包一层，保证 Server 拿到的是 basename（引用链接的可见文字也用它）。
  form.set('file', new File([await openAsBlob(filePath)], fileName))
  return services.withServerBinaryFetch(
    '/api/attachment/upload',
    { method: 'POST', body: form as unknown as BodyInit },
    async (response) => {
      if (!response.ok)
        throw await parseAttachmentError(response, attachmentUploadTooLargeMessage())
      return (await response.json()) as Record<string, unknown>
    },
  )
}
