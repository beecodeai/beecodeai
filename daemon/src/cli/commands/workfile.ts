import { createWriteStream } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Command } from 'commander'
import { openCurrentWorkfile } from '../../services/workfile-service'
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

/** fsync 后原子改名：--output 要么不存在，要么是完整文件。 */
async function publishWorkfile(tempPath: string, target: string): Promise<void> {
  const handle = await open(tempPath, 'r+')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(tempPath, target)
}

interface WorkfileContent {
  mediaType: string
  sizeBytes: number
}

/** 文件在另一台电脑时走原中转：正文经 Server 转发。 */
async function relayWorkfile(
  workfileRef: string,
  tempPath: string,
  services: CliCommandServices,
): Promise<WorkfileContent> {
  return services.withServerBinaryFetch(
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
}

interface LocalWorkfileSource {
  canonicalPath: string
  mediaType: string
}

/**
 * workfile/get 返回 canonicalPath 说明文件就在这台电脑，直接复制本机文件。
 *
 * 程序令牌模式没有本机电脑身份、正文地址也不接受 Program 令牌，维持原行为直接走中转。
 */
async function localWorkfileSource(
  workfileRef: string,
  services: CliCommandServices,
): Promise<LocalWorkfileSource | null> {
  if (services.runtime.programMode()) return null
  const metadata = (await services.serverApiCall('workfile/get', {
    ref: workfileRef,
  })) as Record<string, unknown>
  if (typeof metadata.canonicalPath !== 'string') return null
  return {
    canonicalPath: metadata.canonicalPath,
    mediaType:
      typeof metadata.mediaType === 'string' ? metadata.mediaType : 'application/octet-stream',
  }
}

/** 从已校验的句柄复制：与 Daemon 读取共用 openCurrentWorkfile，不再按路径重新打开。 */
async function copyLocalWorkfile(
  source: LocalWorkfileSource,
  tempPath: string,
): Promise<WorkfileContent> {
  const { handle } = await openCurrentWorkfile(source.canonicalPath)
  let sizeBytes = 0
  try {
    const stream = handle.createReadStream()
    stream.on('data', (chunk: Buffer | string) => {
      sizeBytes += Buffer.byteLength(chunk)
    })
    await pipeline(stream, createWriteStream(tempPath, { flags: 'wx', mode: 0o600 }))
  } finally {
    await handle.close().catch(() => undefined)
  }
  return { mediaType: source.mediaType, sizeBytes }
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
    const local = await localWorkfileSource(workfileRef, services)
    const result = local
      ? await copyLocalWorkfile(local, tempPath)
      : await relayWorkfile(workfileRef, tempPath, services)
    await publishWorkfile(tempPath, target)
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
