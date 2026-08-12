import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

/** Reads CodeBuddy SDK metadata without loading the SDK or spawning its bundled CLI. */
export async function getCodeBuddyVersion(): Promise<string | undefined> {
  try {
    const sdkRequire = createRequire(import.meta.url)
    const pkgPath = sdkRequire.resolve('@tencent-ai/agent-sdk/package.json')
    const metadata = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
    return typeof metadata.version === 'string' && metadata.version.length > 0
      ? metadata.version
      : undefined
  } catch {
    return undefined
  }
}
