/**
 * upload 命令 — 文件上传（统一接口）
 *
 * beecodeai upload --file <path>
 */

import { createReadStream } from 'node:fs'
import { link, open, stat, unlink } from 'node:fs/promises'
import { request } from 'node:http'
import { request as requestHttps } from 'node:https'
import { basename, dirname, extname, join } from 'node:path'
import type { Command } from 'commander'
import { getUploadTimeoutMs } from '../../env-config'
import { encodeSessionContext, getSessionContext } from '../../session-context'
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
    `${field('sessionId', requireSessionId())}${field('taskId', requireTaskId())}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName.replace(/["\\\r\n]/g, '_')}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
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
    req.write(preamble)
    let sent = 0
    const stream = createReadStream(filePath)
    const timeoutMs = getUploadTimeoutMs()
    req.setTimeout(timeoutMs, () => {
      stream.destroy()
      req.destroy(
        new UploadCommandError(`上传超时（${timeoutMs}ms），请检查网络后重试`, 'Timeout', 408),
      )
    })
    stream.on('data', (chunk: string | Buffer) => {
      sent += Buffer.byteLength(chunk)
      if (process.stderr.isTTY)
        process.stderr.write(
          `\r上传中: ${Math.floor((sent / fileSize) * 100)}% (${sent}/${fileSize} 字节)`,
        )
    })
    stream.on('error', reject)
    stream.on('end', () => {
      req.end(trailer)
      if (process.stderr.isTTY) process.stderr.write('\n')
    })
    stream.pipe(req, { end: false })
  })
  const result = JSON.parse(responseBody)
  output(result, (data) => {
    const d = data as Record<string, unknown>
    console.log(`上传成功: ${d.attachmentRef}`)
  })
}

function attachmentContext(): { sessionId: string; taskId: string } {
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
  const context = getSessionContext()
  if (!context) throw new Error('缺少 session context，无法调用 Server')
  const response = await fetch(`${resolveServerBaseUrl()}/api/attachment/download`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-beecodeai-session-context': encodeSessionContext(context),
    },
    body: JSON.stringify({
      taskId: context.taskId,
      attachmentRef: attachmentRef,
    }),
  })
  if (!response.ok) throw await parseAttachmentError(response)

  const contentType = response.headers.get('content-type')
  const rawLength = response.headers.get('content-length')
  const filename = response.headers.get('x-attachment-filename')
  const mediaType = response.headers.get('x-attachment-media-type')
  if (
    contentType?.toLowerCase() !== 'application/octet-stream' ||
    !rawLength ||
    !/^(0|[1-9][0-9]*)$/.test(rawLength) ||
    !filename ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(filename) ||
    !mediaType ||
    !/^[-+.A-Za-z0-9]+\/[-+.A-Za-z0-9]+$/.test(mediaType)
  ) {
    throw new UploadCommandError('附件下载响应非法', 'InvalidAttachmentResponse', 502)
  }
  const contentLength = Number(rawLength)
  if (
    !Number.isSafeInteger(contentLength) ||
    contentLength < 0 ||
    contentLength > 100 * 1024 * 1024
  ) {
    throw new UploadCommandError('附件下载响应非法', 'InvalidAttachmentResponse', 502)
  }
  if (!response.body) {
    throw new UploadCommandError('附件下载响应非法', 'InvalidAttachmentResponse', 502)
  }

  const targetDir = dirname(outputPath)
  const tempPath = join(targetDir, `.${basename(outputPath)}.beecodeai-${crypto.randomUUID()}.tmp`)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(tempPath, 'wx', 0o600)
    const reader = response.body.getReader()
    let received = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > contentLength) {
        await reader.cancel()
        throw new UploadCommandError('附件下载响应长度不匹配', 'InvalidAttachmentResponse', 502)
      }
      await handle.write(value)
    }
    if (received !== contentLength) {
      throw new UploadCommandError('附件下载响应长度不匹配', 'InvalidAttachmentResponse', 502)
    }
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

  output({ path: outputPath, filename, mediaType: mediaType, size: contentLength }, () =>
    console.log(`下载成功: ${outputPath}`),
  )
}

export function registerAttachmentCommands(program: Command): void {
  const attachment = program.command('attachment').description('附件管理')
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
