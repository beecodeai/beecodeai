import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { writeComputerConfigAtomic } from '../src/computer/config'
import { ComputerConfigStore, type ConfigWatcher } from '../src/computer/config-store'

describe('ComputerConfigStore watcher failures', () => {
  it('publishes watch creation failure as an invalid generation', async () => {
    const store = new ComputerConfigStore('/missing/computer.json', () => {
      throw new Error('watch unavailable')
    })
    await store.start()
    expect(store.snapshot()).toMatchObject({
      generation: 1,
      valid: false,
      issues: ['watch: watch unavailable'],
    })
    await store.stop()
  })
  it('publishes runtime watcher error and recovers from a later atomic replacement', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'computer-watch-error-'))
    const path = join(dir, 'computer.json')
    let fail!: (error: Error) => void
    let change!: (name: string | null) => void
    const close = vi.fn()
    const watcher: ConfigWatcher = {
      close,
      onError: (listener) => {
        fail = listener
      },
    }
    const store = new ComputerConfigStore(path, (_dir, onChange) => {
      change = onChange
      return watcher
    })
    const seen: number[] = []
    store.subscribe((snapshot) => seen.push(snapshot.generation))
    await store.start()
    fail(new Error('watch died'))
    expect(store.snapshot()).toMatchObject({
      generation: 2,
      valid: false,
      issues: ['watch: watch died'],
    })
    await writeComputerConfigAtomic(path, {
      computer_id: 'c1',
      server_url: 'https://server.test',
      listen_port: 9690,
    })
    change('computer.json')
    for (let attempt = 0; attempt < 100 && !store.snapshot().valid; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 5))
    expect(store.snapshot()).toMatchObject({
      generation: 3,
      valid: true,
      config: { computer_id: 'c1' },
    })
    expect(seen).toEqual([1, 2, 3])
    await store.stop()
    expect(close).toHaveBeenCalled()
  })
})
