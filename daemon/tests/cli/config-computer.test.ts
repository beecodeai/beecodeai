import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

describe('computer config CLI primitive', () => {
  const old = process.env.BEECODEAI_DIR
  afterEach(() => {
    if (old === undefined) delete process.env.BEECODEAI_DIR
    else process.env.BEECODEAI_DIR = old
    vi.resetModules()
  })
  it('writes and reads the persistent Computer configuration', async () => {
    process.env.BEECODEAI_DIR = await mkdtemp(join(tmpdir(), 'computer-cli-'))
    vi.resetModules()
    const { setComputerConfig, getComputerConfigData } = await import(
      '../../src/cli/commands/config'
    )
    await setComputerConfig({
      computerId: 859458,
      serverUrl: 'https://server.example.com',
    })
    expect(await getComputerConfigData()).toEqual({
      valid: true,
      config: {
        computerId: 859458,
        serverUrl: 'https://server.example.com',
      },
    })
  })
  it('rejects invalid values without replacing the previous snapshot', async () => {
    process.env.BEECODEAI_DIR = await mkdtemp(join(tmpdir(), 'computer-cli-'))
    vi.resetModules()
    const { setComputerConfig, getComputerConfigData } = await import(
      '../../src/cli/commands/config'
    )
    await setComputerConfig({
      computerId: 859458,
      serverUrl: 'https://server.example.com',
    })
    await expect(setComputerConfig({ computerId: 746492, serverUrl: 'server' })).rejects.toThrow()
    expect(await getComputerConfigData()).toMatchObject({
      valid: true,
      config: { computerId: 859458 },
    })
  })
})
