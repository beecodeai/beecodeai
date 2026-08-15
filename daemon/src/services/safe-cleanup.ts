import { lstat } from 'node:fs/promises'
import { relative, resolve, sep } from 'node:path'
import { RpcError } from '../errors'

export async function assertNoSymlink(root: string, target: string): Promise<void> {
  const canonicalRoot = resolve(root)
  const canonicalTarget = resolve(target)
  const rel = relative(canonicalRoot, canonicalTarget)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith(sep))
    throw new RpcError('InternalError', `Cleanup target escapes managed root: ${target}`)

  let current = canonicalRoot
  for (const part of rel.split(sep)) {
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
