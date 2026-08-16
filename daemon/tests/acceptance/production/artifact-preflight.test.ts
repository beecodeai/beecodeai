import { describe, expect, it } from 'vitest'
import { runArtifactPreflight } from '../../../src/acceptance/production/artifact-preflight'

describe('production artifact preflight', () => {
  it('requires the Server entry and the audited x64 single-file Daemon artifacts', async () => {
    const result = await runArtifactPreflight('/repo', { isFile: async () => true })

    expect(result.ok).toBe(true)
    expect(result.entries).toEqual([
      '/repo/server/dist/index.js',
      '/repo/daemon/dist/production/beecodeai-linux-x64',
      '/repo/daemon/dist/production/beecodeai-linux-x64.metafile.json',
      '/repo/daemon/dist/production/beecodeai-linux-x64.audit.json',
    ])
  })

  it('fails closed when the single-file Daemon is missing', async () => {
    const result = await runArtifactPreflight('/repo', {
      isFile: async (path: string) => !path.endsWith('/beecodeai-linux-x64'),
    })

    expect(result.ok).toBe(false)
    expect(result.issues).toContainEqual({
      category: 'productionEntry',
      required: '/repo/daemon/dist/production/beecodeai-linux-x64',
    })
  })
})
