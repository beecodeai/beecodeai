import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

/** Reads the bundled Claude CLI metadata without loading the SDK or spawning the CLI. */
export async function getClaudeVersion(): Promise<string | undefined> {
  try {
    const sdkRequire = createRequire(import.meta.url)
    const manifestPath = join(
      dirname(sdkRequire.resolve('@anthropic-ai/claude-agent-sdk')),
      'manifest.json',
    )
    const metadata = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown }
    return typeof metadata.version === 'string' && metadata.version.length > 0
      ? metadata.version
      : undefined
  } catch {
    return undefined
  }
}
