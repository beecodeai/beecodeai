/** Read package metadata without loading the Kimi SDK runtime into the Daemon process. */
export async function getKimiVersion(): Promise<string | undefined> {
  try {
    const { readFile } = await import('node:fs/promises')
    const { dirname } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const sdkEntry = import.meta.resolve('@botiverse/kimi-code-sdk')
    const sdkDir = dirname(fileURLToPath(sdkEntry))
    const pkgPath = `${dirname(sdkDir)}/package.json`
    const content = await readFile(pkgPath, 'utf-8')
    return (JSON.parse(content) as { version: string }).version
  } catch {
    return undefined
  }
}
