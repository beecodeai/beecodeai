import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('Qwen managed Worker production boundary', () => {
  it('registers only managed metadata and never imports the SDK-backed runtime in daemon server', () => {
    const server = readFileSync(new URL('../../src/server.ts', import.meta.url), 'utf8')

    expect(server).not.toContain("from './runtime/qwencode/QwenCodeRuntime'")
    expect(server).toContain("registerManaged('qwencode', getQwenVersion)")
  })

  it('keeps the Qwen SDK dynamic import behind the Worker adapter', () => {
    const adapter = readFileSync(
      new URL('../../src/runtime/qwencode/worker-adapter.ts', import.meta.url),
      'utf8',
    )
    const daemonSources = [
      readFileSync(new URL('../../src/server.ts', import.meta.url), 'utf8'),
      readFileSync(
        new URL('../../src/services/runtime-session-factory.ts', import.meta.url),
        'utf8',
      ),
    ].join('\n')

    expect(adapter).toContain("await import('@qwen-code/sdk')")
    expect(daemonSources).not.toContain("from '@qwen-code/sdk'")
  })
})
