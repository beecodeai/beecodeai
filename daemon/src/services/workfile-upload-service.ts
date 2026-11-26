/**
 * 超大文件上传的服务端（接入器侧）落盘逻辑。
 *
 * 设计（任务 45208，提案终稿 §4/§6.3）：
 * - start 时由 Server 生成候选名，接入器只校验 + wx 创建空文件 + 返回真实路径；
 * - chunk 按 offset 写：offset < 现有大小先截断，offset > 现有大小返回 409；
 *   每片写完 fsync 再返回，掉电最多丢在途一片；
 * - 同一路径串行写，取消排在同一队列里，避免两个写流把文件写坏；
 * - 写/fsync 失败先把文件截回 offset，再返回错误；ENOSPC → InsufficientStorage，
 *   其他 IO 错误 → StorageWriteFailed（data.cause 保留原始原因）。
 *
 * 路径只允许 tasks/<taskId>/files 内；realpath 校验目录，符号链接逃逸也会被拒绝。
 */
import { mkdir, open, realpath, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { RpcError } from '../errors'
import { getDiskCapacityService } from '../resources/disk-capacity'
import { isSafeFileName } from '../session-manager/server-client-contract'
import { taskFilesDir } from './task-paths'

/** 单片上限：与 Server 的 8 MiB 分片合同一致；接入器请求体上限是 10 MiB。 */
export const WORKFILE_UPLOAD_CHUNK_MAX_BYTES = 8 * 1024 * 1024

interface CapacityReader {
  read(): Promise<{ availableBytes: number }>
}

export interface WorkfileUploadDeps {
  capacity?: CapacityReader
  /** 测试注入：包一层 open，用来断言每片 fsync / 注入写盘错误。 */
  openFile?: typeof open
}

function errno(error: unknown): string {
  return (error as NodeJS.ErrnoException | null)?.code ?? ''
}

/** 写盘错误的安全出口：保留原始 errno/消息给抽屉详情和日志，不把路径带出去。 */
function writeFailed(error: unknown): never {
  const cause =
    error instanceof Error ? `${errno(error)}: ${error.message}`.replace(/^: /, '') : String(error)
  if (errno(error) === 'ENOSPC')
    throw new RpcError('InsufficientStorage', '电脑可用空间不足', { cause })
  throw new RpcError('StorageWriteFailed', '保存到电脑失败', { cause })
}

function positiveInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
    throw new RpcError('InvalidParams', `${name} 必须是正整数`)
  return value
}

export class WorkfileUploadService {
  private readonly capacity: CapacityReader
  /** 每个路径一条串行队列；取消排在写之后，避免 Windows 上删除被打开的文件。 */
  private readonly queues = new Map<string, Promise<void>>()

  private readonly openFile: typeof open

  constructor(deps: WorkfileUploadDeps = {}) {
    this.capacity = deps.capacity ?? getDiskCapacityService()
    this.openFile = deps.openFile ?? open
  }

  private runExclusive<T>(path: string, task: () => Promise<T>): Promise<T> {
    const tail = this.queues.get(path) ?? Promise.resolve()
    const run = tail.then(task, task)
    const guard = run.then(
      () => undefined,
      () => undefined,
    )
    this.queues.set(path, guard)
    void guard.then(() => {
      if (this.queues.get(path) === guard) this.queues.delete(path)
    })
    return run
  }

  private async ensureFilesDir(taskId: number): Promise<string> {
    const dir = taskFilesDir(taskId)
    try {
      await mkdir(dir, { recursive: true })
      return await realpath(dir)
    } catch (error) {
      writeFailed(error)
    }
  }

  async start(
    taskId: number,
    candidateName: string,
    totalBytes: number,
  ): Promise<{ canonicalPath: string }> {
    positiveInt(taskId, 'taskId')
    positiveInt(totalBytes, 'totalBytes')
    if (!isSafeFileName(candidateName)) throw new RpcError('InvalidParams', '候选文件名不合法')

    const capacity = await this.capacity.read().catch(writeFailed)
    if (capacity.availableBytes < totalBytes)
      throw new RpcError('InsufficientStorage', '电脑可用空间不足', {
        cause: `需要 ${totalBytes} 字节，可用 ${capacity.availableBytes} 字节`,
      })

    const dir = await this.ensureFilesDir(taskId)
    const canonicalPath = join(dir, candidateName)
    let handle: Awaited<ReturnType<typeof open>>
    try {
      handle = await this.openFile(canonicalPath, 'wx')
    } catch (error) {
      if (errno(error) === 'EEXIST')
        throw new RpcError('UploadNameConflict', '文件名冲突', { cause: errno(error) })
      writeFailed(error)
    }
    try {
      await handle.sync()
    } catch (error) {
      await handle.close().catch(() => undefined)
      await rm(canonicalPath, { force: true }).catch(() => undefined)
      writeFailed(error)
    }
    await handle.close().catch(writeFailed)
    return { canonicalPath }
  }

  async chunk(
    taskId: number,
    canonicalPath: string,
    offset: number,
    body: Uint8Array,
  ): Promise<{ receivedBytes: number }> {
    positiveInt(taskId, 'taskId')
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new RpcError('InvalidParams', 'offset 必须是非负整数')
    if (!isAbsolute(canonicalPath)) throw new RpcError('InvalidParams', '工作区文件路径无效')
    if (body.byteLength === 0) throw new RpcError('InvalidParams', '分片不能为空')
    if (body.byteLength > WORKFILE_UPLOAD_CHUNK_MAX_BYTES)
      throw new RpcError('PayloadTooLarge', '单个分片超过 8 MiB 上限')

    return this.runExclusive(canonicalPath, async () => {
      const dir = await this.ensureFilesDir(taskId).catch(() => {
        throw new RpcError('WorkfileUnavailable', '任务文件目录不可用')
      })
      const target = await realpath(canonicalPath).catch(() => {
        throw new RpcError('ObjectNotFound', '工作区文件不存在')
      })
      if (dirname(target) !== dir)
        throw new RpcError('InvalidParams', '工作区文件不在任务文件目录内')

      const handle = await this.openFile(target, 'r+').catch(writeFailed)
      try {
        const info = await handle.stat().catch(writeFailed)
        if (!info.isFile()) throw new RpcError('InvalidParams', '工作区文件必须是普通文件')
        if (offset > info.size)
          throw new RpcError('UploadOffsetMismatch', '上传偏移与文件大小不一致', {
            receivedBytes: info.size,
          })
        if (offset < info.size) await handle.truncate(offset).catch(writeFailed)

        try {
          let written = 0
          while (written < body.byteLength) {
            const result = await handle.write(
              body,
              written,
              body.byteLength - written,
              offset + written,
            )
            if (result.bytesWritten <= 0) throw new Error('写入 0 字节')
            written += result.bytesWritten
          }
          await handle.sync()
        } catch (error) {
          await handle.truncate(offset).catch(() => undefined)
          writeFailed(error)
        }
        return { receivedBytes: offset + body.byteLength }
      } finally {
        await handle.close().catch(() => undefined)
      }
    })
  }

  async cancel(taskId: number, canonicalPath: string): Promise<{ deleted: true }> {
    positiveInt(taskId, 'taskId')
    if (!isAbsolute(canonicalPath)) throw new RpcError('InvalidParams', '工作区文件路径无效')

    return this.runExclusive(canonicalPath, async () => {
      const dir = await realpath(taskFilesDir(taskId)).catch(() => undefined)
      // 任务目录已经不在了：文件不可能还在，按删除成功处理（cancel 幂等）。
      if (!dir) return { deleted: true }
      const target = await realpath(canonicalPath).catch(() => undefined)
      if (target) {
        if (dirname(target) !== dir)
          throw new RpcError('InvalidParams', '工作区文件不在任务文件目录内')
        await rm(target, { force: true }).catch(writeFailed)
        return { deleted: true }
      }
      // 文件已不存在：仍要确认它的父目录就是任务目录，避免拿任意路径探测。
      const parent = await realpath(dirname(canonicalPath)).catch(() => undefined)
      if (parent !== dir) throw new RpcError('InvalidParams', '工作区文件不在任务文件目录内')
      return { deleted: true }
    })
  }
}
