/**
 * upload 命令 — 文件上传（统一接口）
 *
 * beecodeai upload --file <path>
 *
 * 向后兼容: beecodeai upload-image --file <path>
 */

import { readFileSync } from 'node:fs'
import { basename, extname } from 'node:path'
import type { Command } from 'commander'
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

/** 上传文件的通用实现 */
async function doUpload(filePath: string): Promise<void> {
  const fileBuffer = readFileSync(filePath)
  const fileName = basename(filePath)
  const ext = extname(filePath).toLowerCase().slice(1)
  const mimeType = MIME_MAP[ext] ?? 'application/octet-stream'

  const formData = new FormData()
  formData.append('file', new Blob([fileBuffer], { type: mimeType }), fileName)

  const port = resolveDaemonPort()
  const response = await fetch(`http://localhost:${port}/api/upload`, {
    method: 'POST',
    body: formData,
  })

  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: `HTTP ${response.status}` }))
    throw new Error(error.message ?? 'Upload failed')
  }

  const result = await response.json()
  output(result, (data) => {
    const d = data as Record<string, unknown>
    console.log(`上传成功: ${d.path}`)
  })
}

export function registerUploadCommands(program: Command): void {
  // 统一命令: beecodeai upload --file <path>
  program
    .command('upload')
    .description('上传文件')
    .requiredOption('--file <path>', '文件路径')
    .action(
      withErrorHandling(async (opts: { file: string }) => {
        await doUpload(opts.file)
      }),
    )

  // 向后兼容别名: beecodeai upload-image --file <path>（旧的 upload image）
  program
    .command('upload-image')
    .description('上传文件（upload 的别名，向后兼容）')
    .requiredOption('--file <path>', '文件路径')
    .action(
      withErrorHandling(async (opts: { file: string }) => {
        await doUpload(opts.file)
      }),
    )
}
