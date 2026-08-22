import { open, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative, sep } from 'node:path'
import { Readable } from 'node:stream'
import { contentType } from 'mime-types'
import { RpcError } from '../errors'

export interface ValidatedWorkfile {
  canonicalPath: string
  filename: string
}

export interface OpenedWorkfile {
  stream: ReadableStream<Uint8Array>
  sizeBytes: number
  mediaType: string
}

function isWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate)
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

function unavailable(): never {
  throw new RpcError('WorkfileUnavailable', 'Workfile is unavailable')
}

export class WorkfileService {
  constructor(private readonly resolveWorkdir: (sessionId: number) => Promise<string>) {}

  async validate(sessionId: number, candidatePath: string): Promise<ValidatedWorkfile> {
    const workdir = await realpath(await this.resolveWorkdir(sessionId)).catch(() => {
      throw new RpcError('SessionUnavailable', 'Session workdir is unavailable')
    })
    const canonicalPath = await realpath(candidatePath).catch(unavailable)
    const file = await stat(canonicalPath).catch(unavailable)
    if (!file.isFile()) throw new RpcError('InvalidParams', 'Workfile must be a regular file')
    if (!isWithin(workdir, canonicalPath))
      throw new RpcError('PermissionDenied', 'Workfile must be inside the Session workdir')
    return { canonicalPath, filename: basename(canonicalPath) }
  }

  async open(canonicalPath: string): Promise<OpenedWorkfile> {
    const currentPath = await realpath(canonicalPath).catch(unavailable)
    if (currentPath !== canonicalPath) unavailable()

    const handle = await open(canonicalPath, 'r').catch(unavailable)
    try {
      const file = await handle.stat()
      if (!file.isFile()) unavailable()
      return {
        stream: Readable.toWeb(handle.createReadStream()) as unknown as ReadableStream<Uint8Array>,
        sizeBytes: file.size,
        mediaType: contentType(canonicalPath) || 'application/octet-stream',
      }
    } catch {
      await handle.close().catch(() => undefined)
      unavailable()
    }
  }
}
