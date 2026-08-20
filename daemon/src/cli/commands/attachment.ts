/**
 * upload 命令 — 文件上传（统一接口）
 *
 * beecodeai upload --file <path>
 */

import { link, open, readFile, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import type { Command } from 'commander'
import { attachmentDownloadPath, attachmentRelativePath } from '../../utils/attachment-ref.js'
import { addPublicCommand } from '../public-command-metadata'
import type { CliCommandServices } from '../runtime-services'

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
  const payload = await readFile(filePath)
  const form = new FormData()
  form.set('taskId', String(services.requireTaskId()))
  form.set('file', new Blob([payload], { type: mimeType }), fileName)
  const response = await services.serverFetch('/api/attachment/upload', {
    method: 'POST',
    body: form,
  })
  if (!response.ok) throw await parseAttachmentError(response)
  const result = await response.json()
  services.output(result, (data) => {
    const d = data as Record<string, unknown>
    services.write(`上传成功: ${d.attachmentRef}`)
  })
}

function attachmentContext(services: CliCommandServices): { sessionId: number; taskId: number } {
  return { sessionId: services.requireSessionId(), taskId: services.requireTaskId() }
}

async function parseAttachmentError(response: Response): Promise<UploadCommandError> {
  const fallback = `HTTP ${response.status}`
  const value = await response.json().catch(() => null)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return new UploadCommandError(fallback, 'HttpError', response.status)
  }
  const detail = value as Record<string, unknown>
  return new UploadCommandError(
    typeof detail.message === 'string' ? detail.message : fallback,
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
  const response = await services.serverFetch(attachmentDownloadPath(attachmentRef))
  if (!response.ok) throw await parseAttachmentError(response)

  const bytes = Buffer.from(await response.arrayBuffer())
  const filename = basename(relative)
  const mediaType = response.headers.get('content-type') || 'application/octet-stream'
  const targetDir = dirname(outputPath)
  const tempPath = join(targetDir, `.${basename(outputPath)}.beecodeai-${crypto.randomUUID()}.tmp`)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(tempPath, 'wx', 0o600)
    await handle.write(bytes)
    await handle.sync()
    await handle.close()
    handle = undefined
    await link(tempPath, outputPath)
    await unlink(tempPath)
  } catch (error) {
    await handle?.close().catch(() => undefined)
    await unlink(tempPath).catch(() => undefined)
    throw error
  }

  services.output({ path: outputPath, filename, mediaType, size: bytes.length }, () =>
    services.write(`下载成功: ${outputPath}`),
  )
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
