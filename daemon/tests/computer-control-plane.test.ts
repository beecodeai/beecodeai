import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { writeComputerConfigAtomic } from '../src/computer/config'
import { ComputerControlPlane } from '../src/computer/control-plane'

const waitFor = async (fn: () => boolean) => {
  for (let i = 0; i < 100; i++) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('timeout')
}
describe('ComputerControlPlane', () => {
  it('does not register before listenerReady and exposes config/register snapshots', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'control-plane-'))
    const path = join(dir, 'computer.json')
    await writeComputerConfigAtomic(path, {
      computer_id: 'c1',
      server_url: 'http://127.0.0.1:1',
      listen_port: 19628,
    })
    const client = vi.fn(async () => ({ kind: 'success' as const, computer_id: 'c1' }))
    const plane = new ComputerControlPlane({
      configPath: path,
      client,
      stopRuntimes: async () => [],
    })
    await plane.start()
    expect(client).not.toHaveBeenCalled()
    plane.listenerReady(19628)
    await waitFor(() => plane.snapshot().register.state === 'registered')
    expect(plane.snapshot()).toMatchObject({
      configuration: { valid: true, generation: 1, config: { computer_id: 'c1' } },
      register: { state: 'registered' },
    })
    await plane.stop()
  })
})
