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
      computerId: 'c1',
      serverUrl: 'https://server.example.com',
      listenPort: 9690,
      advertiseEndpoint: 'http://computer.test:9690',
    })
    expect(await getComputerConfigData()).toEqual({
      valid: true,
      config: {
        computer_id: 'c1',
        server_url: 'https://server.example.com',
        listen_port: 9690,
        advertise_endpoint: 'http://computer.test:9690',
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
      computerId: 'c1',
      serverUrl: 'https://server.example.com',
      listenPort: 9690,
    })
    await expect(
      setComputerConfig({ computerId: 'c2', serverUrl: 'server', listenPort: 9690 }),
    ).rejects.toThrow()
    expect(await getComputerConfigData()).toMatchObject({
      valid: true,
      config: { computer_id: 'c1' },
    })
  })
})
