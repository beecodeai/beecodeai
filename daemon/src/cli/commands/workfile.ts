import { createWriteStream } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Command } from 'commander'
import { workfileDownloadPath } from '../../utils/workfile-ref'
import { withMarkdownReference } from '../markdown-reference'
import { addPublicCommand } from '../public-command-metadata'
import {
  type AttachmentFetchResponse,
  type CliCommandServices,
  cliError,
  invalidParams,
} from '../runtime-services'

class WorkfileResponseError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    readonly data?: unknown,
  ) {
    super(message)
  }
}

async function responseError(response: AttachmentFetchResponse): Promise<Error> {
  const value = await response.json().catch(() => null)
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const detail = value as Record<string, unknown>
    if (typeof detail.code === 'string' && typeof detail.message === 'string') {
      return new WorkfileResponseError(detail.message, detail.code, response.status, detail.data)
    }
  }
  return new WorkfileResponseError(`HTTP ${response.status}`, 'HttpError', response.status)
}

async function downloadWorkfile(
  workfileRef: string,
  outputPath: string,
  services: CliCommandServices,
): Promise<void> {
  const target = resolve(services.runtime.cwd, outputPath)
  const tempPath = join(
    dirname(target),
    `.${basename(target)}.beecodeai-${crypto.randomUUID()}.tmp`,
  )
  await mkdir(dirname(target), { recursive: true })
  // Android 的 SELinux 禁止 link（EACCES），用「查存在 + rename」保持 --output 必须是新文件。
  if (await lstat(target).catch(() => null)) {
    throw invalidParams(`输出文件已存在，请换一个路径：${target}`)
  }
  try {
    const result = await services.withServerBinaryFetch(
      workfileDownloadPath(workfileRef),
      undefined,
      async (response) => {
        if (!response.ok) throw await responseError(response)
        if (!response.body) throw cliError('InvalidEndpointResponse', 'Workfile 响应缺少正文')
        const rawLength = response.headers.get('content-length')
        const expected = rawLength === null ? undefined : Number(rawLength)
        if (expected !== undefined && (!Number.isSafeInteger(expected) || expected < 0)) {
          await response.body.cancel()
          throw cliError('InvalidEndpointResponse', 'Workfile 响应长度无效')
        }
        let sizeBytes = 0
        const source = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
        source.on('data', (chunk: Buffer) => {
          sizeBytes += chunk.length
        })
        await pipeline(source, createWriteStream(tempPath, { flags: 'wx', mode: 0o600 }))
        if (expected !== undefined && sizeBytes !== expected)
          throw cliError('InvalidEndpointResponse', 'Workfile 下载不完整')
        return {
          mediaType: response.headers.get('content-type') || 'application/octet-stream',
          sizeBytes,
        }
      },
    )
    const handle = await open(tempPath, 'r+')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tempPath, target)
    services.output({ path: target, ...result })
  } catch (error) {
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}

export function registerWorkfileCommands(program: Command, services: CliCommandServices): void {
  const workfile = addPublicCommand(program, 'workfile')
  workfile
    .command('create')
    .description('创建工作区文件实时引用')
    .requiredOption('--file <path>', '当前工作目录内的文件路径')
    .action(
      services.withErrorHandling(async (options: { file: string }) => {
        const result = await services.serverApiCall('workfile/create', {
          sessionId: services.requireSessionId(),
          candidatePath: resolve(services.runtime.cwd, options.file),
        })
        services.output(withMarkdownReference(result as Record<string, unknown>, 'workfileRef'))
      }),
    )
  workfile
    .command('download')
    .description('下载工作区文件的当前内容')
    .requiredOption('--ref <ref>', 'mention://workfile 引用')
    .requiredOption('--output <path>', '输出文件路径（必须是新文件）')
    .action(
      services.withErrorHandling(async (options: { ref: string; output: string }) => {
        await downloadWorkfile(options.ref, options.output, services)
      }),
    )
}
