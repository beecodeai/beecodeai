import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

function listTypeScriptSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    return entry.isDirectory()
      ? listTypeScriptSources(path)
      : entry.name.endsWith('.ts')
        ? [path]
        : []
  })
}

describe('daemon composition entrypoint', () => {
  it('uses Daemon as the only production process identity without an AgentServer shim', () => {
    const entrypoint = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
    const composition = readFileSync(new URL('../src/daemon.ts', import.meta.url), 'utf8')
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
    const claude = readFileSync(new URL('../CLAUDE.md', import.meta.url), 'utf8')
    const protocol = readFileSync(new URL('../docs/wire-protocol-v4.2.md', import.meta.url), 'utf8')
    expect(entrypoint).toContain("import { Daemon } from './daemon'")
    expect(entrypoint).toContain('new Daemon({ port, host })')
    expect(entrypoint).not.toContain('AgentServer')
    expect(composition).not.toContain('AgentServer')
    for (const document of [readme, claude, protocol]) {
      expect(document).not.toContain('AgentServer')
      expect(document).not.toContain('├── server.ts')
    }
  })

  it('keeps deleted server.ts owner references out of production sources', () => {
    const sourceRoot = fileURLToPath(new URL('../src', import.meta.url))
    const staleReferences = listTypeScriptSources(sourceRoot).filter((path) =>
      readFileSync(path, 'utf8').includes('server.ts'),
    )
    expect(staleReferences).toEqual([])
  })
})
