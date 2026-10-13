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
    const definitions = readFileSync(
      new URL('../../src/runtime/worker/runtime-worker-definition.ts', import.meta.url),
      'utf8',
    )
    const daemonSources = [
      readFileSync(new URL('../../src/runtime/daemon-runtime-host.ts', import.meta.url), 'utf8'),
      readFileSync(
        new URL('../../src/services/runtime-session-factory.ts', import.meta.url),
        'utf8',
      ),
    ].join('\n')

    expect(definitions).toContain("await import('../claude/worker-adapter')")
    expect(daemonSources).not.toContain("from '@anthropic-ai/claude-agent-sdk'")
    expect(daemonSources).not.toContain("from './runtime/claude/ClaudeRuntime'")
  })

  it('reports the external Claude Code product and never resolves the package CLI', () => {
    const version = readFileSync(
      new URL('../../src/runtime/claude/version.ts', import.meta.url),
      'utf8',
    )
    const options = readFileSync(
      new URL('../../src/runtime/claude/options.ts', import.meta.url),
      'utf8',
    )

    expect(version).toContain("resolveExternalProduct('claude')")
    expect(version).not.toContain('execFileAsync')
    expect(version).not.toContain("['--version']")
    expect(version).not.toContain('manifest.json')
    expect(options).toContain('pathToClaudeCodeExecutable: claudePath')
    expect(options).toContain('Claude Code executable is unavailable')
  })
})
