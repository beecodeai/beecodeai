/**
 * upload 命令 — 文件上传（统一接口）
 *
 * beecodeai upload --file <path>
 */

import { createWriteStream, openAsBlob } from 'node:fs'
import { link, open, stat, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Command } from 'commander'
import { FormData } from 'undici'
import { ATTACHMENT_MAX_BYTES, attachmentTooLargeMessage } from '../../attachment-limits.js'
import { attachmentDownloadPath, attachmentRelativePath } from '../../utils/attachment-ref.js'
import { addPublicCommand } from '../public-command-metadata'
import type { AttachmentFetchResponse, CliCommandServices } from '../runtime-services'

const MIME_MAP: Record<string, string> = {
  // 图片
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  // 文本
  txt: 'text/plain',
  md: 'text/markdown',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  ts: 'application/typescript',
  tsx: 'application/typescript',
  json: 'application/json',
  csv: 'text/csv',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  xml: 'application/xml',
  py: 'application/x-python-code',
  log: 'text/plain',
  // 文档/二进制
  pdf: 'application/pdf',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
}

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
  const ext = extname(filePath).toLowerCase().slice(1)
  const mimeType = MIME_MAP[ext] ?? 'application/octet-stream'
  const fileStat = await stat(filePath)
  if (!fileStat.isFile()) throw new Error('附件必须是常规文件')
  if (fileStat.size > ATTACHMENT_MAX_BYTES) throw new Error(attachmentTooLargeMessage())
  const form = new FormData()
  form.set('taskId', String(services.requireTaskId()))
  form.set('file', await openAsBlob(filePath, { type: mimeType }), fileName)
  const result = await services.withServerAttachmentFetch(
    '/api/attachment/upload',
    { method: 'POST', body: form as unknown as BodyInit },
    async (response) => {
      if (!response.ok) throw await parseAttachmentError(response)
      return response.json()
    },
  )
  services.output(result, (data) => {
    const d = data as Record<string, unknown>
    services.write(`上传成功: ${d.attachmentRef}`)
  })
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
    return new UploadCommandError(
      response.status === 413 ? attachmentTooLargeMessage() : fallback,
      'HttpError',
      response.status,
    )
  }
  const detail = value as Record<string, unknown>
  return new UploadCommandError(
    response.status === 413
      ? attachmentTooLargeMessage()
      : typeof detail.message === 'string'
        ? detail.message
        : fallback,
    typeof detail.code === 'string' ? detail.code : 'HttpError',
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
  try {
    const result = await services.withServerAttachmentFetch(
      attachmentDownloadPath(attachmentRef),
      undefined,
      async (response) => {
        if (!response.ok) throw await parseAttachmentError(response)
        if (!response.body) throw new Error('附件响应缺少正文')
        const rawLength = response.headers.get('content-length')
        const contentLength = rawLength === null ? undefined : Number(rawLength)
        if (
          contentLength !== undefined &&
          (!Number.isSafeInteger(contentLength) || contentLength < 0)
        ) {
          await response.body.cancel()
          throw new Error('附件响应长度无效')
        }
        if (contentLength !== undefined && contentLength > ATTACHMENT_MAX_BYTES) {
          await response.body.cancel()
          throw new Error(attachmentTooLargeMessage())
        }

        let size = 0
        const limiter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            size += chunk.length
            callback(
              size > ATTACHMENT_MAX_BYTES ? new Error(attachmentTooLargeMessage()) : null,
              chunk,
            )
          },
        })
        const destination = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 })
        const source = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
        await pipeline(source, limiter, destination)
        if (contentLength !== undefined && size !== contentLength) throw new Error('附件下载不完整')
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
    services.output({ path: outputPath, filename, ...result }, () =>
      services.write(`下载成功: ${outputPath}`),
    )
  } catch (error) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}

export function registerAttachmentCommands(program: Command, services: CliCommandServices): void {
  const { output, serverApiCall, withErrorHandling, write } = services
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
        output(result, (data) => write(JSON.stringify(data, null, 2)))
      }),
    )

  attachment
    .command('download')
    .description('下载附件')
    .requiredOption('--ref <ref>', 'attachment:// 引用')
    .requiredOption('--output <path>', '输出文件路径（不得已存在）')
    .action(
      withErrorHandling(async (opts: { ref: string; output: string }) => {
        await downloadAttachment(opts.ref, opts.output, services)
      }),
    )

  attachment
    .command('delete')
    .description('删除附件')
    .requiredOption('--id <id>', '附件 ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await serverApiCall('attachment/delete', {
          ...attachmentContext(services),
          id: opts.id,
        })
        output(result, () => write(`已删除附件: ${opts.id}`))
      }),
    )
}
