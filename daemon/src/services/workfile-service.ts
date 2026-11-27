import { type FileHandle, open, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative, sep } from 'node:path'
import { Readable } from 'node:stream'
import { RpcError } from '../errors'

export interface ValidatedWorkfile {
  canonicalPath: string
  filename: string
}

export interface WorkfileRange {
  start: number
  end: number
}

export interface OpenedWorkfile {
  stream: ReadableStream<Uint8Array>
  body?: BodyInit
  sizeBytes: number
  /** 窗口读时给出真实服务的闭区间与当前文件大小（Content-Range 的唯一来源）。 */
  range?: { start: number; end: number; total: number }
  /** 该资源支持 Range（整段与窗口响应都声明）。 */
  acceptRanges?: boolean
}

export interface CurrentWorkfile {
  handle: FileHandle
  sizeBytes: number
}

function isWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate)
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

function unavailable(): never {
  throw new RpcError('WorkfileUnavailable', '工作区文件不可用')
}

/**
 * 打开当前 Workfile 文件并做统一校验：当前真实路径必须仍是校验时的规范路径，
 * 且必须是普通文件。
 *
 * Daemon 读取（open）与 CLI 本机复制共用这一条判定，避免两边各写一套规则；
 * 调用方拿到的是已经校验过的句柄，校验与读取是同一个文件。
 */
export async function openCurrentWorkfile(canonicalPath: string): Promise<CurrentWorkfile> {
  const currentPath = await realpath(canonicalPath).catch(unavailable)
  if (currentPath !== canonicalPath) unavailable()
  const handle = await open(canonicalPath, 'r').catch(unavailable)
  try {
    const file = await handle.stat()
    if (!file.isFile()) unavailable()
    return { handle, sizeBytes: file.size }
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

export class WorkfileService {
  constructor(private readonly resolveWorkdir: (sessionId: number) => Promise<string>) {}

  async validate(sessionId: number, candidatePath: string): Promise<ValidatedWorkfile> {
    const workdir = await realpath(await this.resolveWorkdir(sessionId)).catch(() => {
      throw new RpcError('SessionUnavailable', '会话工作目录不可用')
    })
    const canonicalPath = await realpath(candidatePath).catch(unavailable)
    const file = await stat(canonicalPath).catch(unavailable)
    if (!file.isFile()) throw new RpcError('InvalidParams', '工作区文件必须是普通文件')
    if (!isWithin(workdir, canonicalPath))
      throw new RpcError('PermissionDenied', '工作区文件必须位于会话工作目录内')
    return { canonicalPath, filename: basename(canonicalPath) }
  }

  /**
   * 实时打开当前文件。range 是闭区间字节窗口：
   * - 缺省 / 窗口对当前 size 不可满足（start > min(end, size-1)，含 size==0）-> 整段 200；
   * - 可满足 -> 206，end 按当前 size clamp，sizeBytes 一律由 offset 计算，
   *   绝不取 Bun Blob 的 .size（它只反映请求区间长度、越界时不反映真实可读字节）。
   */
  async open(canonicalPath: string, range?: WorkfileRange): Promise<OpenedWorkfile> {
    const { handle, sizeBytes: size } = await openCurrentWorkfile(canonicalPath)
    try {
      if (range) {
        const end = Math.min(range.end, size - 1)
        if (range.start <= end) {
          const sizeBytes = end - range.start + 1
          const meta = {
            range: { start: range.start, end, total: size },
            acceptRanges: true,
          }
          if (typeof Bun !== 'undefined') {
            await handle.close()
            const body = Bun.file(canonicalPath).slice(range.start, end + 1)
            return { stream: body.stream(), body, sizeBytes, ...meta }
          }
          return {
            stream: Readable.toWeb(
              handle.createReadStream({ start: range.start, end }),
            ) as unknown as ReadableStream<Uint8Array>,
            sizeBytes,
            ...meta,
          }
        }
        // start > end'：窗口不可满足，按整段 200 返回（Server 映射为 416 并给出 bytes */size）。
      }

      if (typeof Bun !== 'undefined') {
        await handle.close()
        const body = Bun.file(canonicalPath)
        return {
          stream: body.stream(),
          body,
          sizeBytes: size,
          acceptRanges: true,
        }
      }
      return {
        stream: Readable.toWeb(handle.createReadStream()) as unknown as ReadableStream<Uint8Array>,
        sizeBytes: size,
        acceptRanges: true,
      }
    } catch {
      await handle.close().catch(() => undefined)
      unavailable()
    }
  }
}
