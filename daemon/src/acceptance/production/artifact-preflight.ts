import { stat } from 'node:fs/promises'
import { join } from 'node:path'

async function defaultIsFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

export async function runArtifactPreflight(
  repositoryRoot: string,
  {
    daemonExecutable,
    isFile = defaultIsFile,
  }: { daemonExecutable?: string; isFile?: (path: string) => Promise<boolean> } = {},
) {
  const issues: Array<{ category: string; required: string }> = []
  const daemonProductionRoot = join(repositoryRoot, 'daemon/dist/production')
  const entries = daemonExecutable
    ? [join(repositoryRoot, 'server/dist/index.js'), daemonExecutable]
    : [
        join(repositoryRoot, 'server/dist/index.js'),
        join(daemonProductionRoot, 'beecodeai-linux-x64'),
        join(daemonProductionRoot, 'beecodeai-linux-x64.metafile.json'),
        join(daemonProductionRoot, 'beecodeai-linux-x64.audit.json'),
      ]
  for (const path of entries) {
    if (!(await isFile(path))) issues.push({ category: 'productionEntry', required: path })
  }
  return { ok: issues.length === 0, entries, issues }
}
