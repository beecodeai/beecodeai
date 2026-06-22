/**
 * upload 子命令组 — 文件上传
 *
 * beecodeai upload image --file <path>
 */

import { readFileSync } from 'node:fs'
import { basename, extname } from 'node:path'
import type { Command } from 'commander'
import { output, resolveDaemonPort, withErrorHandling } from '../shared'

const MIME_MAP: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
}

export function registerUploadCommands(program: Command): void {
  const upload = program.command('upload').description('文件上传')

  // upload image
  upload
    .command('image')
    .description('上传图片')
    .requiredOption('--file <path>', '文件路径')
    .action(
      withErrorHandling(async (opts: { file: string }) => {
        const fileBuffer = readFileSync(opts.file)
        const fileName = basename(opts.file)
        const ext = extname(opts.file).toLowerCase().slice(1)
        const mimeType = MIME_MAP[ext] ?? 'application/octet-stream'

        const formData = new FormData()
        formData.append('file', new Blob([fileBuffer], { type: mimeType }), fileName)

        const port = resolveDaemonPort()
        const response = await fetch(`http://localhost:${port}/api/upload/image`, {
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
      }),
    )
}
