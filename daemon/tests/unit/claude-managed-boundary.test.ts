import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('Claude managed Worker production boundary', () => {
  it('registers only managed metadata and never imports the SDK-backed runtime in daemon server', () => {
    const server = readFileSync(
      new URL('../../src/runtime/daemon-runtime-host.ts', import.meta.url),
      'utf8',
    )
    const registration = readFileSync(
      new URL('../../src/runtime/managed-runtime-registration.ts', import.meta.url),
      'utf8',
    )

    expect(server).not.toContain("from './runtime/claude/ClaudeRuntime'")
    expect(server).toContain('registerManagedRuntimeMetadata(getRuntimeManager())')
    expect(registration).toContain('claude: getClaudeVersion')
  })

  it('keeps SDK loading behind the dynamically imported Worker adapter', () => {
    const entryAdapter = readFileSync(
      new URL('../../src/runtime/worker/worker-entry-adapter.ts', import.meta.url),
      'utf8',
    )
    const daemonSources = [
      readFileSync(new URL('../../src/runtime/daemon-runtime-host.ts', import.meta.url), 'utf8'),
      readFileSync(
        new URL('../../src/services/runtime-session-factory.ts', import.meta.url),
        'utf8',
      ),
    ].join('\n')

    expect(entryAdapter).toContain("await import('../claude/worker-adapter')")
    expect(daemonSources).not.toContain("from '@anthropic-ai/claude-agent-sdk'")
    expect(daemonSources).not.toContain("from './runtime/claude/ClaudeRuntime'")
  })

  it('reads managed bundled CLI metadata without spawning Claude CLI', () => {
    const version = readFileSync(
      new URL('../../src/runtime/claude/version.ts', import.meta.url),
      'utf8',
    )

    expect(version).toContain("sdkRequire.resolve('@anthropic-ai/claude-agent-sdk')")
    expect(version).toContain("'manifest.json'")
    expect(version).not.toContain("from 'node:child_process'")
    expect(version).not.toContain('execFile')
    expect(version).not.toContain('claude --version')
  })
})
