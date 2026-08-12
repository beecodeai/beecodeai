import { readFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const sourceRoot = join(import.meta.dirname, '../../src')
const forbiddenLegacyOwnership = [
  /task-session-coordinator/i,
  /coordinateCommittedTaskEvents/i,
  /提交后投递.*session 生命周期/i,
  /双写 push 到各 session/i,
]

async function productionSources(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true })
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const target = join(path, entry.name)
      if (entry.isDirectory()) return productionSources(target)
      return entry.isFile() && entry.name.endsWith('.ts') ? [target] : []
    }),
  )
  return nested.flat()
}

describe('legacy Runtime ownership', () => {
  it('keeps TaskSessionCoordinator unreachable from production handlers and scheduler owners', async () => {
    const roots = [
      join(sourceRoot, 'handlers'),
      join(sourceRoot, 'services'),
      join(sourceRoot, 'session'),
    ]
    const files = (await Promise.all(roots.map(productionSources))).flat()
    const forbidden = files.filter((file) => !file.endsWith('task-session-coordinator.ts'))
    for (const file of forbidden) {
      const source = readFileSync(file, 'utf8')
      for (const forbiddenPattern of forbiddenLegacyOwnership) {
        expect(source, file).not.toMatch(forbiddenPattern)
      }
    }
  })

  it('makes SessionManager the only Daemon-level runtime drain owner', () => {
    const source = readFileSync(join(sourceRoot, 'daemon.ts'), 'utf8')
    expect(source).toContain('sessionManager.beginDrain()')
    expect(source).toContain('sessionManager.listRuntimeSessionIds()')
    expect(source).toContain('sessionManager.stop({ session_id: sessionId, reason })')
    expect(source).not.toContain('runtimeHost.registry.close(')
  })
})
