/**
 * upload 命令 — 文件上传（统一接口）
 *
 * beecodeai upload --file <path>
 */

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { request } from 'node:http'
import { basename, extname } from 'node:path'
import type { Command } from 'commander'
import { getUploadTimeoutMs } from '../../env-config'
import { output, resolveDaemonPort, withErrorHandling } from '../shared'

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
    readonly max_bytes?: number,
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
  const port = resolveDaemonPort()
  const boundary = `----beecodeai-${crypto.randomUUID()}`
  const preamble = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName.replace(/["\\\r\n]/g, '_')}"\r\nContent-Type: ${mimeType}\r\n\r\n`,
  )
  const trailer = Buffer.from(`\r\n--${boundary}--\r\n`)
  const responseBody = await new Promise<string>((resolve, reject) => {
    const req = request(
      {
        host: 'localhost',
        port,
        path: '/api/upload',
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
                  (JSON.parse(text) as { max_bytes?: number }).max_bytes,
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
    console.log(`上传成功: ${d.path}`)
  })
}

export function registerUploadCommands(program: Command): void {
  program
    .command('upload')
    .description('上传文件')
    .requiredOption('--file <path>', '文件路径')
    .action(
      withErrorHandling(async (opts: { file: string }) => {
        await doUpload(opts.file)
      }),
    )
}
