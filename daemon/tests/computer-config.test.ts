import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeComputerConfigAtomic } from '../install-support/config-contract.mjs'
import { ComputerConfigSchema, readComputerConfig } from '../src/computer/config'

const valid = {
  computerId: 248727,
  serverUrl: 'https://server.example.com',
  computerToken: '248727.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
}

describe('Computer config', () => {
  it('strictly parses and canonicalizes the approved fields', () => {
    expect(
      ComputerConfigSchema.parse({ ...valid, serverUrl: 'https://server.example.com/' }),
    ).toEqual(valid)
    expect(() => ComputerConfigSchema.parse({ ...valid, extra: true })).toThrow()
    expect(() => ComputerConfigSchema.parse({ ...valid, listenPort: 9690 })).toThrow()
    expect(() =>
      ComputerConfigSchema.parse({ ...valid, serverUrl: 'https://u:p@server.example.com' }),
    ).toThrow()
    expect(() =>
      ComputerConfigSchema.parse({ ...valid, serverUrl: 'https://server.example.com/path' }),
    ).toThrow()
    expect(() => ComputerConfigSchema.parse({ ...valid, futureExtension: true })).toThrow()
  })

  it('atomically writes a private canonical file and reads it as one snapshot', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'computer-config-'))
    const path = join(dir, 'computer.json')
    await writeComputerConfigAtomic(path, valid)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(valid)
    expect(await readComputerConfig(path)).toEqual({ valid: true, config: valid })
  })

  it('reports the complete invalid snapshot instead of retaining an old value', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'computer-config-'))
    const path = join(dir, 'computer.json')
    await writeFile(path, '{"computerId":')
    const snapshot = await readComputerConfig(path)
    expect(snapshot.valid).toBe(false)
    if (!snapshot.valid) expect(snapshot.issues[0]).toContain('JSON')
  })
})
