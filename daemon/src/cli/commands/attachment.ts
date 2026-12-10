/**
 * upload 命令 — 文件上传（统一接口）
 *
 * beecodeai upload --file <path>
 */

import { createWriteStream } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Command } from 'commander'
import {
  ATTACHMENT_READ_MAX_BYTES,
  ATTACHMENT_UPLOAD_MAX_BYTES,
  attachmentReadTooLargeMessage,
} from '../../attachment-limits.js'
import { attachmentDownloadPath, attachmentRelativePath } from '../../utils/attachment-ref.js'
import { parseAttachmentError, uploadAttachment } from '../attachment-transfer'
import { withMarkdownReference } from '../markdown-reference'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, cliError, invalidParams } from '../runtime-services'

/** 帮助里展示的上传上限：与 Server/Daemon 的校验值同源，改上限时帮助跟着变。 */
const ATTACHMENT_UPLOAD_LIMIT_LABEL = `${ATTACHMENT_UPLOAD_MAX_BYTES / (1024 * 1024)} MiB`

/** 上传文件的通用实现 */
async function doUpload(filePath: string, services: CliCommandServices): Promise<void> {
  // 程序令牌模式允许不带 taskId（孤儿附件由后续任务/评论认领）。
  const taskId = services.runtime.programMode() ? undefined : services.requireTaskId()
  const result = await uploadAttachment(filePath, services, taskId)
  services.output(withMarkdownReference(result, 'attachmentRef'))
}

function attachmentContext(services: CliCommandServices): Record<string, number> {
  // attachment/get 只认 id；sessionId/taskId 是历史参数，程序令牌模式不需要会话。
  if (services.runtime.programMode()) return {}
  return { sessionId: services.requireSessionId(), taskId: services.requireTaskId() }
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
  // Android 的 SELinux 禁止 link（EACCES），用「查存在 + rename」保持 --output 必须是新文件。
  if (await lstat(outputPath).catch(() => null)) {
    throw invalidParams(`输出文件已存在，请换一个路径：${outputPath}`)
  }
  try {
    const result = await services.withServerBinaryFetch(
      attachmentDownloadPath(attachmentRef),
      undefined,
      async (response) => {
        if (!response.ok)
          throw await parseAttachmentError(response, attachmentReadTooLargeMessage())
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
        if (contentLength !== undefined && contentLength > ATTACHMENT_READ_MAX_BYTES) {
          await response.body.cancel()
          throw cliError('PayloadTooLarge', attachmentReadTooLargeMessage())
        }

        let size = 0
        const limiter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            size += chunk.length
            callback(
              size > ATTACHMENT_READ_MAX_BYTES
                ? cliError('PayloadTooLarge', attachmentReadTooLargeMessage())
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
    await rename(tempPath, outputPath)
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
    .description(`上传附件（最大 ${ATTACHMENT_UPLOAD_LIMIT_LABEL}）`)
    .requiredOption(
      '--file <path>',
      '文件路径（更大的文件用 beecodeai workfile create 创建实时引用）',
    )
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
