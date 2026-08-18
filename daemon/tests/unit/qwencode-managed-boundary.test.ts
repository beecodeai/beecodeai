import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('Qwen managed Worker production boundary', () => {
  it('registers only managed metadata and never imports the SDK-backed runtime in daemon server', () => {
    const server = readFileSync(
      new URL('../../src/runtime/daemon-runtime-host.ts', import.meta.url),
      'utf8',
    )
    const registration = readFileSync(
      new URL('../../src/runtime/managed-runtime-registration.ts', import.meta.url),
      'utf8',
    )

    expect(server).not.toContain("from './runtime/qwencode/QwenCodeRuntime'")
    expect(server).toContain('registerManagedRuntimeMetadata(getRuntimeManager())')
    expect(registration).toContain('qwencode: getQwenVersion')
  })

  it('keeps the Qwen SDK dynamic import behind the Worker adapter', () => {
    const adapter = readFileSync(
      new URL('../../src/runtime/qwencode/worker-adapter.ts', import.meta.url),
      'utf8',
    )
    const daemonSources = [
      readFileSync(new URL('../../src/runtime/daemon-runtime-host.ts', import.meta.url), 'utf8'),
      readFileSync(
        new URL('../../src/services/runtime-session-factory.ts', import.meta.url),
        'utf8',
      ),
    ].join('\n')

    expect(adapter).toContain("await import('@qwen-code/sdk')")
    expect(daemonSources).not.toContain("from '@qwen-code/sdk'")
  })

  it('reads managed runtime version metadata without spawning the bundled Qwen CLI', () => {
    const version = readFileSync(
      new URL('../../src/runtime/qwencode/version.ts', import.meta.url),
      'utf8',
    )

    expect(version).toContain('export async function getQwenVersion')
    expect(version).toContain("resolveExternalProduct('qwen')")
    expect(version).not.toContain('@qwen-code/sdk/package.json')
    expect(version).not.toContain("from 'node:child_process'")
    expect(version).not.toContain('execFile')
    expect(version).not.toContain('cli.js')
  })
})
