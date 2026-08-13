import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeComputerConfigAtomic } from '../src/computer/config'
import { ComputerConfigStore } from '../src/computer/config-store'

const waitFor = async (fn: () => boolean) => {
  for (let i = 0; i < 100; i++) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('timeout')
}

describe('ComputerConfigStore', () => {
  it('publishes an initial generation and wakes on an atomic replacement', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'config-store-'))
    const path = join(dir, 'computer.json')
    const store = new ComputerConfigStore(path)
    const generations: number[] = []
    store.subscribe((s) => generations.push(s.generation))
    await store.start()
    expect(store.snapshot()).toMatchObject({ generation: 1, valid: false })
    await writeComputerConfigAtomic(path, {
      computer_id: 'c1',
      server_url: 'http://127.0.0.1:1',
      listen_port: 9690,
    })
    await waitFor(() => store.snapshot().valid)
    expect(store.snapshot()).toMatchObject({
      generation: 2,
      valid: true,
      config: { computer_id: 'c1' },
    })
    expect(generations).toEqual([1, 2])
    await store.stop()
  })
})
