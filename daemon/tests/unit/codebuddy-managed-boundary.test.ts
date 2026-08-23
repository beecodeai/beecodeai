import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('CodeBuddy managed Worker production boundary', () => {
  it('registers only managed metadata and never imports the SDK-backed runtime in daemon server', () => {
    const server = readFileSync(
      new URL('../../src/runtime/daemon-runtime-host.ts', import.meta.url),
      'utf8',
    )
    const registration = readFileSync(
      new URL('../../src/runtime/managed-runtime-registration.ts', import.meta.url),
      'utf8',
    )

    expect(server).not.toContain("from './runtime/codebuddy/CodeBuddyRuntime'")
    expect(server).toContain('registerManagedRuntimeMetadata(getRuntimeManager())')
    expect(registration).toContain('codebuddy: getCodeBuddyVersion')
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

    expect(definitions).toContain("await import('../codebuddy/worker-adapter')")
    expect(daemonSources).not.toContain("from '@tencent-ai/agent-sdk'")
    expect(daemonSources).not.toContain("from './runtime/codebuddy/CodeBuddyRuntime'")
  })

  it('reads managed runtime version metadata without spawning the bundled CodeBuddy CLI', () => {
    const version = readFileSync(
      new URL('../../src/runtime/codebuddy/version.ts', import.meta.url),
      'utf8',
    )

    expect(version).toContain('export async function getCodeBuddyVersion')
    expect(version).toContain("resolveExternalProduct('codebuddy')")
    expect(version).not.toContain('@tencent-ai/agent-sdk/package.json')
    expect(version).not.toContain("from 'node:child_process'")
    expect(version).not.toContain('execFile')
    expect(version).not.toContain('codebuddy --version')
  })
})
