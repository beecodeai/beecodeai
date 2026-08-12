import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('daemon composition entrypoint', () => {
  it('uses Daemon as the only production process identity without an AgentServer shim', () => {
    const entrypoint = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
    const composition = readFileSync(new URL('../src/daemon.ts', import.meta.url), 'utf8')
    expect(entrypoint).toContain("import { Daemon } from './daemon'")
    expect(entrypoint).toContain('new Daemon({ port, host })')
    expect(entrypoint).not.toContain('AgentServer')
    expect(composition).not.toContain('AgentServer')
  })
})
