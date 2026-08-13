import { lstat, rm } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'
import { RpcError } from '../errors'

export interface SessionCleanupAssets {
  managedRoot: string
  storePath: string
  wrapperPath: string
  workdirReferencePath: string
  workdirDeletePath?: string
  eventCachePath: string
  materializationPath: string
}

async function assertNoSymlink(root: string, target: string): Promise<void> {
  const canonicalRoot = resolve(root)
  const canonicalTarget = resolve(target)
  const rel = relative(canonicalRoot, canonicalTarget)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith(sep))
    throw new RpcError('InternalError', `Cleanup target escapes managed root: ${target}`)

  const parts = rel.split(sep)
  let current = canonicalRoot
  for (const part of parts) {
    current = resolve(current, part)
    try {
      const entry = await lstat(current)
      if (entry.isSymbolicLink())
        throw new RpcError('InternalError', `Cleanup target contains a symbolic link: ${current}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
  }
}

export async function cleanupSessionAssets(assets: SessionCleanupAssets): Promise<void> {
  const targets = [
    assets.storePath,
    `${assets.storePath}-wal`,
    `${assets.storePath}-shm`,
    `${assets.storePath}.writer-lease`,
    assets.wrapperPath,
    assets.eventCachePath,
    assets.materializationPath,
    ...(assets.workdirDeletePath ? [assets.workdirDeletePath] : []),
  ]
  for (const target of targets) await assertNoSymlink(assets.managedRoot, target)
  try {
    for (const target of targets) await rm(target, { recursive: true, force: true })
    // Remove the now-empty Session-private wrapper parent, never the shared sessions directory.
    await rm(dirname(assets.wrapperPath), { recursive: true, force: true })
  } catch (error) {
    if (error instanceof RpcError) throw error
    throw new RpcError('InternalError', `Failed to clean Session assets: ${String(error)}`)
  }
}
