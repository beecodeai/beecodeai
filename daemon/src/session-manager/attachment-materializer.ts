import { createWriteStream } from 'node:fs'
import { link, lstat, mkdir, rm } from 'node:fs/promises'
import { join, posix, resolve, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ATTACHMENT_MAX_BYTES } from '../attachment-limits.js'
import { taskRoot, taskUploadsDir } from '../services/task-paths.js'
import { attachmentRelativePath } from '../utils/attachment-ref.js'
import {
  attachmentAbortError,
  type DownloadedAttachment,
  readAttachmentBody,
  throwAttachmentSignalReason,
} from './attachment-body-stream'
import {
  classifyServerResourceError,
  materializeResource,
  ResourceMaterializationError,
  resourceFailureMessage,
} from './resource-materialization'

const MATERIALIZATION_TIMEOUT_MS = 90_000

export interface MaterializedAttachment {
  ref: string
  path?: string
  error?: string
  isTemporaryCredential?: boolean
}

interface MaterializedFile {
  path: string
  isTemporaryCredential: boolean
}

export interface SessionAttachmentMaterializerOptions {
  root?: string
  download(
    taskId: number,
    attachmentRef: string,
    signal: AbortSignal,
  ): Promise<DownloadedAttachment>
}

interface Inflight {
  controller: AbortController
  promise: Promise<MaterializedFile>
  settled: boolean
  waiters: number
}

function assertTaskId(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid Task ID')
}

async function ensureRealDirectories(root: string, relativeDirectory: string): Promise<void> {
  let current = root
  await mkdir(current, { recursive: true })
  const rootStat = await lstat(current)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
    throw new Error('Attachment destination is not a directory')
  for (const segment of relativeDirectory.split('/').filter(Boolean)) {
    current = join(current, segment)
    try {
      const stat = await lstat(current)
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error('Attachment destination is not a directory')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      try {
        await mkdir(current)
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError
        const stat = await lstat(current)
        if (!stat.isDirectory() || stat.isSymbolicLink())
          throw new Error('Attachment destination is not a directory')
      }
    }
  }
}

function isInside(root: string, path: string): boolean {
  const normalizedRoot = resolve(root)
  const normalizedPath = resolve(path)
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}${sep}`)
}

async function waitForInflight(entry: Inflight, signal?: AbortSignal): Promise<MaterializedFile> {
  if (signal?.aborted) throw attachmentAbortError()
  if (!signal) return entry.promise

  return new Promise<MaterializedFile>((resolvePromise, rejectPromise) => {
    const aborted = () => rejectPromise(attachmentAbortError())
    signal.addEventListener('abort', aborted, { once: true })
    entry.promise.then(
      (path) => {
        signal.removeEventListener('abort', aborted)
        resolvePromise(path)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', aborted)
        rejectPromise(error)
      },
    )
  })
}

export class SessionAttachmentMaterializer {
  private readonly root: string
  private readonly download: SessionAttachmentMaterializerOptions['download']
  private readonly inflight = new Map<string, Inflight>()

  constructor(options: SessionAttachmentMaterializerOptions) {
    this.root = options.root ?? ''
    this.download = options.download
  }

  async materialize(
    taskId: number,
    refs: string[],
    signal?: AbortSignal,
  ): Promise<MaterializedAttachment[]> {
    assertTaskId(taskId)
    const uploadsRoot = this.root ? join(this.taskBase(taskId), 'uploads') : taskUploadsDir(taskId)
    const results: MaterializedAttachment[] = []

    for (const ref of new Set(refs)) {
      const relativePath = attachmentRelativePath(ref)
      const destinationPath = join(uploadsRoot, ...relativePath.split('/'))
      if (!isInside(uploadsRoot, destinationPath)) throw new Error('Invalid attachment ref')

      const existing = await this.existingFile(destinationPath)
      if (existing) {
        try {
          const downloaded = await this.download(
            taskId,
            ref,
            signal ?? new AbortController().signal,
          )
          await downloaded.body.cancel().catch(() => undefined)
          results.push({
            ref,
            path: existing,
            ...(downloaded.isTemporaryCredential ? { isTemporaryCredential: true } : {}),
          })
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') throw error
          const reason =
            error instanceof ResourceMaterializationError
              ? error.reason
              : classifyServerResourceError(error).reason
          results.push({ ref, error: resourceFailureMessage(reason) })
        }
        continue
      }

      await ensureRealDirectories(uploadsRoot, posix.dirname(relativePath))
      try {
        const materialized = await this.materializeOne(taskId, ref, destinationPath, signal)
        results.push({
          ref,
          path: materialized.path,
          ...(materialized.isTemporaryCredential ? { isTemporaryCredential: true } : {}),
        })
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') throw error
        const reason =
          error instanceof ResourceMaterializationError ? error.reason : 'local_write_failed'
        results.push({ ref, error: resourceFailureMessage(reason) })
      }
    }
    return results
  }

  private taskBase(taskId: number): string {
    return this.root ? join(this.root, 'tasks', String(taskId)) : taskRoot(taskId)
  }

  private async existingFile(path: string): Promise<string | undefined> {
    try {
      const stat = await lstat(path)
      if (!stat.isFile() || stat.isSymbolicLink())
        throw new Error('Attachment destination is not a regular file')
      return resolve(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private async materializeOne(
    taskId: number,
    ref: string,
    destinationPath: string,
    signal?: AbortSignal,
  ): Promise<MaterializedFile> {
    const key = `${taskId}\0${ref}`
    let entry = this.inflight.get(key)
    if (!entry) {
      const controller = new AbortController()
      const stagingRoot = join(this.taskBase(taskId), '.attachment-staging', crypto.randomUUID())
      const created: Inflight = {
        controller,
        promise: Promise.resolve({ path: '', isTemporaryCredential: false }),
        settled: false,
        waiters: 0,
      }
      const timeout = setTimeout(
        () => controller.abort(new ResourceMaterializationError('timeout', false)),
        MATERIALIZATION_TIMEOUT_MS,
      )
      created.promise = this.downloadAndPublish(
        taskId,
        ref,
        destinationPath,
        stagingRoot,
        controller.signal,
      ).finally(async () => {
        clearTimeout(timeout)
        created.settled = true
        if (this.inflight.get(key) === created) this.inflight.delete(key)
        await rm(stagingRoot, { recursive: true, force: true })
      })
      entry = created
      this.inflight.set(key, entry)
    }

    entry.waiters += 1
    try {
      return await waitForInflight(entry, signal)
    } finally {
      entry.waiters -= 1
      if (entry.waiters === 0 && !entry.settled) entry.controller.abort()
    }
  }

  private async downloadAndPublish(
    taskId: number,
    ref: string,
    destinationPath: string,
    stagingRoot: string,
    signal: AbortSignal,
  ): Promise<MaterializedFile> {
    await mkdir(stagingRoot, { recursive: true, mode: 0o700 })
    const stagingPath = join(stagingRoot, 'attachment.part')
    let isTemporaryCredential = false
    const materialized = await materializeResource(
      async () => {
        await rm(stagingPath, { force: true })
        let downloaded: DownloadedAttachment
        try {
          downloaded = await this.download(taskId, ref, signal)
          isTemporaryCredential = downloaded.isTemporaryCredential === true
        } catch (error) {
          if (signal.aborted) throwAttachmentSignalReason(signal)
          throw classifyServerResourceError(error)
        }

        if (
          !downloaded.mediaType ||
          !downloaded.filename ||
          (downloaded.contentLength !== undefined &&
            (!Number.isSafeInteger(downloaded.contentLength) || downloaded.contentLength < 0))
        ) {
          await downloaded.body.cancel().catch(() => undefined)
          throw new ResourceMaterializationError('validation_failed', false)
        }
        if (
          downloaded.contentLength !== undefined &&
          downloaded.contentLength > ATTACHMENT_MAX_BYTES
        ) {
          await downloaded.body.cancel().catch(() => undefined)
          throw new ResourceMaterializationError('too_large', false)
        }

        let sourceFailed = false
        const destination = createWriteStream(stagingPath, { flags: 'wx', mode: 0o600 })
        let size = 0
        const limiter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            size += chunk.length
            if (size > ATTACHMENT_MAX_BYTES) {
              callback(new ResourceMaterializationError('too_large', false))
              return
            }
            callback(null, chunk)
          },
        })
        try {
          await pipeline(
            readAttachmentBody(downloaded.body, signal, () => {
              sourceFailed = true
            }),
            limiter,
            destination,
            { signal },
          )
        } catch (error) {
          if (signal.aborted) throwAttachmentSignalReason(signal)
          if (error instanceof ResourceMaterializationError) throw error
          throw new ResourceMaterializationError(
            sourceFailed ? 'network' : 'local_write_failed',
            sourceFailed,
          )
        }
        if (downloaded.contentLength !== undefined && size !== downloaded.contentLength)
          throw new ResourceMaterializationError('validation_failed', false)
        return undefined
      },
      { signal },
    )
    if (materialized.status === 'failed')
      throw new ResourceMaterializationError(materialized.reason, false)

    try {
      await link(stagingPath, destinationPath)
      return { path: resolve(destinationPath), isTemporaryCredential }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        throw new ResourceMaterializationError('local_write_failed', false)
      const existing = await this.existingFile(destinationPath)
      if (!existing) throw new ResourceMaterializationError('local_write_failed', false)
      return { path: existing, isTemporaryCredential }
    }
  }
}
