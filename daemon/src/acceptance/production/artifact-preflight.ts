import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  MANAGED_RUNTIME_MANIFEST,
  MANAGED_RUNTIME_TYPES,
  type ManagedRuntimeType,
} from '../../runtime/managed-runtime-manifest'

async function defaultIsFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

export async function runArtifactPreflight(
  repositoryRoot: string,
  { isFile = defaultIsFile }: { isFile?: (path: string) => Promise<boolean> } = {},
) {
  const issues: Array<{ category: string; runtimeType?: ManagedRuntimeType; required: string }> = []
  const requiredEntries = [
    join(repositoryRoot, 'server/dist/index.js'),
    join(repositoryRoot, 'daemon/dist/index.js'),
    join(repositoryRoot, 'daemon/dist/runtime/worker/worker-entry.js'),
    join(repositoryRoot, 'daemon/dist/runtime/worker/worker-gate-entry.js'),
  ]
  for (const path of requiredEntries) {
    if (!(await isFile(path))) issues.push({ category: 'productionEntry', required: path })
  }

  const runtimes = []
  for (const runtimeType of MANAGED_RUNTIME_TYPES) {
    const path = join(
      repositoryRoot,
      'daemon/dist',
      MANAGED_RUNTIME_MANIFEST[runtimeType].acceptance.compiledAdapter,
    )
    const present = await isFile(path)
    runtimes.push({ runtimeType, path, present })
    if (!present) issues.push({ category: 'runtimeArtifact', runtimeType, required: path })
  }
  return { ok: issues.length === 0, runtimes, entries: requiredEntries, issues }
}
