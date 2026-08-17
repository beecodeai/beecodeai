/**
 * upload 命令 — 文件上传（统一接口）
 *
 * beecodeai upload --file <path>
 */

import { once } from 'node:events'
import { createReadStream } from 'node:fs'
import { link, open, stat, unlink } from 'node:fs/promises'
import { request } from 'node:http'
import { request as requestHttps } from 'node:https'
import { basename, dirname, extname, join } from 'node:path'
import type { Command } from 'commander'
import { getUploadTimeoutMs } from '../../env-config'
import { attachmentDownloadPath, attachmentRelativePath } from '../../utils/attachment-ref.js'
import { addPublicCommand } from '../public-command-metadata'
import {
  output,
  requireSessionId,
  requireTaskId,
  resolveServerBaseUrl,
  serverApiCall,
  withErrorHandling,
} from '../shared'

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
async function doUpload(filePath: string): Promise<void> {
  const fileName = basename(filePath)
  const ext = extname(filePath).toLowerCase().slice(1)
  const mimeType = MIME_MAP[ext] ?? 'application/octet-stream'
  const fileSize = (await stat(filePath)).size
  const endpoint = new URL(`${resolveServerBaseUrl()}/api/attachment/upload`)
  const boundary = `----beecodeai-${crypto.randomUUID()}`
  const field = (name: string, value: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
  const preamble = Buffer.from(
    `${field('taskId', String(requireTaskId()))}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName.replace(/["\\\r\n]/g, '_')}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
  )
  const trailer = Buffer.from(`\r\n--${boundary}--\r\n`)
  const responseBody = await new Promise<string>((resolve, reject) => {
    const transport = endpoint.protocol === 'https:' ? requestHttps : request
    const req = transport(
      {
        protocol: endpoint.protocol,
        hostname: endpoint.hostname,
        port: endpoint.port || undefined,
        path: endpoint.pathname,
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': String(preamble.length + fileSize + trailer.length),
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          if ((response.statusCode ?? 500) >= 400) {
            try {
              reject(
                new UploadCommandError(
                  (JSON.parse(text) as { message?: string }).message ??
                    `HTTP ${response.statusCode}`,
                  (JSON.parse(text) as { code?: string }).code ?? 'HttpError',
                  response.statusCode ?? 500,
                  (JSON.parse(text) as { maxBytes?: number }).maxBytes,
                ),
              )
            } catch {
              reject(new Error(text || `HTTP ${response.statusCode}`))
            }
            return
          }
          resolve(text)
        })
      },
    )
    req.on('error', reject)
    let sent = 0
    const stream = createReadStream(filePath)
    const timeoutMs = getUploadTimeoutMs()
    req.setTimeout(timeoutMs, () => {
      stream.destroy()
      req.destroy(
        new UploadCommandError(`上传超时（${timeoutMs}ms），请检查网络后重试`, 'Timeout', 408),
      )
    })
    void (async () => {
      try {
        req.write(preamble)
        for await (const chunk of stream) {
          sent += Buffer.byteLength(chunk)
          if (!req.write(chunk)) await once(req, 'drain')
          if (process.stderr.isTTY)
            process.stderr.write(
              `\r上传中: ${Math.floor((sent / fileSize) * 100)}% (${sent}/${fileSize} 字节)`,
            )
        }
        req.end(trailer)
        if (process.stderr.isTTY) process.stderr.write('\n')
      } catch (error) {
        req.destroy()
        reject(error)
      }
    })()
  })
  const result = JSON.parse(responseBody)
  output(result, (data) => {
    const d = data as Record<string, unknown>
    console.log(`上传成功: ${d.attachmentRef}`)
  })
}

function attachmentContext(): { sessionId: number; taskId: number } {
  return { sessionId: requireSessionId(), taskId: requireTaskId() }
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

async function downloadAttachment(attachmentRef: string, outputPath: string): Promise<void> {
  const relative = attachmentRelativePath(attachmentRef)
  const response = await fetch(`${resolveServerBaseUrl()}${attachmentDownloadPath(attachmentRef)}`)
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

  output({ path: outputPath, filename, mediaType, size: bytes.length }, () =>
    console.log(`下载成功: ${outputPath}`),
  )
}

export function registerAttachmentCommands(program: Command): void {
  const attachment = addPublicCommand(program, 'attachment')
  attachment
    .command('upload')
    .description('上传附件')
    .requiredOption('--file <path>', '文件路径')
    .action(
      withErrorHandling(async (opts: { file: string }) => {
        await doUpload(opts.file)
      }),
    )

  attachment
    .command('get')
    .description('获取附件元数据')
    .requiredOption('--id <id>', '附件 ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await serverApiCall('attachment/get', {
          ...attachmentContext(),
          id: opts.id,
        })
        output(result, (data) => console.log(JSON.stringify(data, null, 2)))
      }),
    )

  attachment
    .command('download')
    .description('下载附件')
    .requiredOption('--ref <ref>', 'attachment:// 引用')
    .requiredOption('--output <path>', '输出文件路径（不得已存在）')
    .action(
      withErrorHandling(async (opts: { ref: string; output: string }) => {
        await downloadAttachment(opts.ref, opts.output)
      }),
    )

  attachment
    .command('delete')
    .description('删除附件')
    .requiredOption('--id <id>', '附件 ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await serverApiCall('attachment/delete', {
          ...attachmentContext(),
          id: opts.id,
        })
        output(result, () => console.log(`已删除附件: ${opts.id}`))
      }),
    )
}
