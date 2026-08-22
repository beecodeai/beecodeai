import { constants } from 'node:fs'
import { access, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, posix, resolve, sep } from 'node:path'
import { attachmentRelativePath } from '../utils/attachment-ref.js'
import {
  classifyServerResourceError,
  materializeResource,
  resourceFailureMessage,
} from './resource-materialization'

export interface DownloadedAttachment {
  bytes: Buffer
  contentLength: number
  mediaType: string
  filename: string
}

export interface MaterializedAttachment {
  ref: string
  path?: string
  error?: string
}

export interface SessionAttachmentMaterializerOptions {
  root: string
  download(sessionId: number, attachmentRef: string): Promise<DownloadedAttachment>
}

function assertCanonicalSessionId(sessionId: number): void {
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) throw new Error('Invalid Session ID')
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
      await mkdir(current)
    }
  }
}

function isInside(root: string, path: string): boolean {
  const normalizedRoot = resolve(root)
  const normalizedPath = resolve(path)
  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}${sep}`)
}

export class SessionAttachmentMaterializer {
  private readonly root: string
  private readonly download: SessionAttachmentMaterializerOptions['download']

  constructor(options: SessionAttachmentMaterializerOptions) {
    this.root = options.root
    this.download = options.download
  }

  async materialize(sessionId: number, refs: string[]): Promise<MaterializedAttachment[]> {
    assertCanonicalSessionId(sessionId)
    const unique = [...new Set(refs)]
    const sessionRoot = join(this.root, String(sessionId))
    const uploadsRoot = join(sessionRoot, 'uploads')
    const stagingRoot = join(sessionRoot, '.attachment-staging', crypto.randomUUID())
    const results: MaterializedAttachment[] = []

    try {
      await mkdir(stagingRoot, { recursive: true, mode: 0o700 })
      for (const [index, ref] of unique.entries()) {
        const relativePath = attachmentRelativePath(ref)
        const destinationPath = join(uploadsRoot, ...relativePath.split('/'))
        if (!isInside(uploadsRoot, destinationPath)) throw new Error('Invalid attachment ref')
        const downloaded = await materializeResource(async () => {
          try {
            return await this.download(sessionId, ref)
          } catch (error) {
            throw classifyServerResourceError(error)
          }
        })
        if (downloaded.status === 'failed') {
          results.push({ ref, error: resourceFailureMessage(downloaded.reason) })
          continue
        }
        if (
          !Number.isSafeInteger(downloaded.value.contentLength) ||
          downloaded.value.contentLength < 0 ||
          downloaded.value.bytes.length !== downloaded.value.contentLength ||
          !downloaded.value.mediaType ||
          !downloaded.value.filename
        ) {
          results.push({ ref, error: resourceFailureMessage('validation_failed') })
          continue
        }
        await ensureRealDirectories(uploadsRoot, posix.dirname(relativePath))
        try {
          await access(destinationPath, constants.F_OK)
          const destinationStat = await lstat(destinationPath)
          if (!destinationStat.isFile() || destinationStat.isSymbolicLink())
            throw new Error('Attachment destination is not a regular file')
          const existing = await readFile(destinationPath)
          if (!existing.equals(downloaded.value.bytes)) {
            results.push({ ref, error: resourceFailureMessage('conflict') })
            continue
          }
          results.push({ ref, path: resolve(destinationPath) })
          continue
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        const temporaryPath = join(stagingRoot, `${index}.part`)
        try {
          await writeFile(temporaryPath, downloaded.value.bytes, { mode: 0o600, flag: 'wx' })
          await rename(temporaryPath, destinationPath)
          results.push({ ref, path: resolve(destinationPath) })
        } catch {
          await rm(temporaryPath, { force: true })
          results.push({ ref, error: resourceFailureMessage('local_write_failed') })
        }
      }
      return results
    } finally {
      await rm(dirname(stagingRoot), { recursive: true, force: true })
    }
  }
}
