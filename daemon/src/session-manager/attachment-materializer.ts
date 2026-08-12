import { constants } from 'node:fs'
import { access, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, posix, resolve, sep } from 'node:path'

export interface DownloadedAttachment {
  bytes: Buffer
  contentLength: number
  mediaType: string
  filename: string
}

export interface MaterializedAttachment {
  ref: string
  path: string
}

export interface SessionAttachmentMaterializerOptions {
  root: string
  download(sessionId: string, attachmentRef: string): Promise<DownloadedAttachment>
}

interface PreparedFile {
  ref: string
  relativePath: string
  temporaryPath: string
  destinationPath: string
  bytes: Buffer
}

function assertCanonicalSessionId(sessionId: string): void {
  if (
    !sessionId ||
    sessionId === '.' ||
    sessionId === '..' ||
    sessionId.includes('/') ||
    sessionId.includes('\\') ||
    sessionId.includes('\0')
  )
    throw new Error('Invalid Session ID')
}

function attachmentRelativePath(ref: string): string {
  const prefix = 'attachment://'
  if (!ref.startsWith(prefix)) throw new Error('Invalid attachment ref')
  const relative = ref.slice(prefix.length)
  let decoded: string
  try {
    decoded = decodeURIComponent(relative)
  } catch {
    throw new Error('Invalid attachment ref')
  }
  if (
    !relative ||
    relative.startsWith('/') ||
    relative.includes('\\') ||
    relative.includes('//') ||
    decoded !== relative ||
    posix.normalize(relative) !== relative ||
    relative.split('/').some((segment) => !segment || segment === '.' || segment === '..')
  )
    throw new Error('Invalid attachment ref')
  return relative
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

  async materialize(sessionId: string, refs: string[]): Promise<MaterializedAttachment[]> {
    assertCanonicalSessionId(sessionId)
    const unique = [...new Set(refs)]
    const sessionRoot = join(this.root, sessionId)
    const uploadsRoot = join(sessionRoot, 'uploads')
    const stagingRoot = join(sessionRoot, '.attachment-staging', crypto.randomUUID())
    const prepared: PreparedFile[] = []
    const published: string[] = []

    try {
      await mkdir(stagingRoot, { recursive: true, mode: 0o700 })
      for (const ref of unique) {
        const relativePath = attachmentRelativePath(ref)
        const destinationPath = join(uploadsRoot, ...relativePath.split('/'))
        if (!isInside(uploadsRoot, destinationPath)) throw new Error('Invalid attachment ref')
        const downloaded = await this.download(sessionId, ref)
        if (
          !Number.isSafeInteger(downloaded.contentLength) ||
          downloaded.contentLength < 0 ||
          downloaded.bytes.length !== downloaded.contentLength
        )
          throw new Error('Attachment length mismatch')
        if (!downloaded.mediaType || !downloaded.filename)
          throw new Error('Invalid attachment metadata')
        const temporaryPath = join(stagingRoot, `${prepared.length}.part`)
        await writeFile(temporaryPath, downloaded.bytes, { mode: 0o600, flag: 'wx' })
        prepared.push({
          ref,
          relativePath,
          temporaryPath,
          destinationPath,
          bytes: downloaded.bytes,
        })
      }

      for (const file of prepared) {
        await ensureRealDirectories(uploadsRoot, posix.dirname(file.relativePath))
        try {
          await access(file.destinationPath, constants.F_OK)
          const destinationStat = await lstat(file.destinationPath)
          if (!destinationStat.isFile() || destinationStat.isSymbolicLink())
            throw new Error('Attachment destination is not a regular file')
          const existing = await readFile(file.destinationPath)
          if (!existing.equals(file.bytes)) throw new Error('Attachment content conflict')
          await rm(file.temporaryPath, { force: true })
          continue
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        await rename(file.temporaryPath, file.destinationPath)
        published.push(file.destinationPath)
      }

      return prepared.map((file) => ({ ref: file.ref, path: resolve(file.destinationPath) }))
    } catch (error) {
      await Promise.all(published.map((path) => rm(path, { force: true })))
      throw error
    } finally {
      await rm(dirname(stagingRoot), { recursive: true, force: true })
    }
  }
}
