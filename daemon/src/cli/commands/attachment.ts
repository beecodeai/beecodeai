/**
 * upload 命令 — 文件上传（统一接口）
 *
 * beecodeai upload --file <path>
 */

import { createWriteStream, openAsBlob } from 'node:fs'
import { link, mkdir, open, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Command } from 'commander'
import { ATTACHMENT_MAX_BYTES, attachmentTooLargeMessage } from '../../attachment-limits.js'
import { attachmentDownloadPath, attachmentRelativePath } from '../../utils/attachment-ref.js'
import { withMarkdownReference } from '../markdown-reference'
import { addPublicCommand } from '../public-command-metadata'
import {
  type AttachmentFetchResponse,
  type CliCommandServices,
  cliError,
  invalidParams,
} from '../runtime-services'

class UploadCommandError extends Error {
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

/** 上传文件的通用实现 */
async function doUpload(filePath: string, services: CliCommandServices): Promise<void> {
  const fileName = basename(filePath)
  const fileStat = await stat(filePath)
  if (!fileStat.isFile()) throw invalidParams('附件必须是常规文件')
  if (fileStat.size > ATTACHMENT_MAX_BYTES)
    throw cliError('PayloadTooLarge', attachmentTooLargeMessage())
  const form = new FormData()
  form.set('taskId', String(services.requireTaskId()))
  form.set('file', await openAsBlob(filePath), fileName)
  const result = await services.withServerBinaryFetch(
    '/api/attachment/upload',
    { method: 'POST', body: form as unknown as BodyInit },
    async (response) => {
      if (!response.ok) throw await parseAttachmentError(response)
      return response.json()
    },
  )
  services.output(withMarkdownReference(result as Record<string, unknown>, 'attachmentRef'))
}

function attachmentContext(services: CliCommandServices): { sessionId: number; taskId: number } {
  return { sessionId: services.requireSessionId(), taskId: services.requireTaskId() }
}

async function parseAttachmentError(
  response: AttachmentFetchResponse,
): Promise<UploadCommandError> {
  const fallback = `HTTP ${response.status}`
  const value = await response.json().catch(() => null)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return new UploadCommandError(fallback, 'HttpError', response.status)
  }
  const detail = value as Record<string, unknown>
  const code = typeof detail.code === 'string' ? detail.code : 'HttpError'
  return new UploadCommandError(
    code === 'PayloadTooLarge'
      ? attachmentTooLargeMessage()
      : typeof detail.message === 'string'
        ? detail.message
        : fallback,
    code,
    response.status,
    typeof detail.maxBytes === 'number' ? detail.maxBytes : undefined,
    detail.data,
  )
}

async function downloadAttachment(
  attachmentRef: string,
  outputPath: string,
  services: CliCommandServices,
): Promise<void> {
  const relative = attachmentRelativePath(attachmentRef)
  const filename = basename(relative)
  const targetDir = dirname(outputPath)
  const tempPath = join(targetDir, `.${basename(outputPath)}.beecodeai-${crypto.randomUUID()}.tmp`)
  await mkdir(targetDir, { recursive: true })
  try {
    const result = await services.withServerBinaryFetch(
      attachmentDownloadPath(attachmentRef),
      undefined,
      async (response) => {
        if (!response.ok) throw await parseAttachmentError(response)
        if (!response.body) throw cliError('InvalidEndpointResponse', '附件响应缺少正文')
        const rawLength = response.headers.get('content-length')
        const contentLength = rawLength === null ? undefined : Number(rawLength)
        if (
          contentLength !== undefined &&
          (!Number.isSafeInteger(contentLength) || contentLength < 0)
        ) {
          await response.body.cancel()
          throw cliError('InvalidEndpointResponse', '附件响应长度无效')
        }
        if (contentLength !== undefined && contentLength > ATTACHMENT_MAX_BYTES) {
          await response.body.cancel()
          throw cliError('PayloadTooLarge', attachmentTooLargeMessage())
        }

        let size = 0
        const limiter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            size += chunk.length
            callback(
              size > ATTACHMENT_MAX_BYTES
                ? cliError('PayloadTooLarge', attachmentTooLargeMessage())
                : null,
              chunk,
            )
          },
        })
        const destination = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 })
        const source = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
        await pipeline(source, limiter, destination)
        if (contentLength !== undefined && size !== contentLength)
          throw cliError('InvalidEndpointResponse', '附件下载不完整')
        return {
          mediaType: response.headers.get('content-type') || 'application/octet-stream',
          size,
        }
      },
    )
    const handle = await open(tempPath, 'r+')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await link(tempPath, outputPath)
    } finally {
      await unlink(tempPath).catch(() => undefined)
    }
    services.output({ path: outputPath, filename, ...result })
  } catch (error) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}

export function registerAttachmentCommands(program: Command, services: CliCommandServices): void {
  const { output, serverApiCall, withErrorHandling } = services
  const attachment = addPublicCommand(program, 'attachment')
  attachment
    .command('upload')
    .description('上传附件')
    .requiredOption('--file <path>', '文件路径')
    .action(
      withErrorHandling(async (opts: { file: string }) => {
        await doUpload(opts.file, services)
      }),
    )

  attachment
    .command('get')
    .description('获取附件元数据')
    .requiredOption('--id <id>', '附件 ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await serverApiCall('attachment/get', {
          ...attachmentContext(services),
          id: opts.id,
        })
        output(withMarkdownReference(result as Record<string, unknown>, 'attachmentRef'))
      }),
    )

  attachment
    .command('download')
    .description('下载附件')
    .requiredOption('--ref <ref>', 'mention://attachment/ 引用')
    .requiredOption('--output <path>', '输出文件路径（必须是新文件）')
    .action(
      withErrorHandling(async (opts: { ref: string; output: string }) => {
        await downloadAttachment(opts.ref, opts.output, services)
      }),
    )
}
