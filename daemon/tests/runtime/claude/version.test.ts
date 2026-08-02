import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { getClaudeVersion } from '../../../src/runtime/claude/version'

describe('getClaudeVersion', () => {
  it('reads the bundled CLI version without spawning Claude or loading the SDK', async () => {
    const sdkRequire = createRequire(import.meta.url)
    const sdkDir = dirname(sdkRequire.resolve('@anthropic-ai/claude-agent-sdk'))
    const manifest = JSON.parse(readFileSync(join(sdkDir, 'manifest.json'), 'utf8')) as {
      version: string
    }

    await expect(getClaudeVersion()).resolves.toBe(manifest.version)
  })
})
