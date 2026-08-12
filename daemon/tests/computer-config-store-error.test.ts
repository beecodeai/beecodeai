import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { writeComputerConfigAtomic } from '../src/computer/config'
import { ComputerConfigStore } from '../src/computer/config-store'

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
  it('retires a failed watcher and reloads through a newly established watcher', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'computer-watch-error-'))
    const path = join(dir, 'computer.json')
    const changes: Array<(name: string | null) => void> = []
    const failures: Array<(error: Error) => void> = []
    const closes = [vi.fn(), vi.fn()]
    let releaseRetry!: () => void
    const retry = new Promise<void>((resolve) => {
      releaseRetry = resolve
    })
    let created = 0
    const store = new ComputerConfigStore(
      path,
      (_dir, onChange) => {
        const index = created++
        changes[index] = onChange
        return {
          close: closes[index] ?? vi.fn(),
          onError: (listener) => {
            failures[index] = listener
          },
        }
      },
      () => retry,
    )
    const seen: number[] = []
    store.subscribe((snapshot) => seen.push(snapshot.generation))
    await store.start()
    failures[0]?.(new Error('watch died'))
    expect(closes[0]).toHaveBeenCalledOnce()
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
    changes[0]?.('computer.json')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(store.snapshot().valid).toBe(false)
    releaseRetry()
    for (let attempt = 0; attempt < 100 && !store.snapshot().valid; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 5))
    expect(created).toBe(2)
    expect(store.snapshot()).toMatchObject({
      generation: 3,
      valid: true,
      config: { computer_id: 'c1' },
    })
    expect(seen).toEqual([1, 2, 3])
    await store.stop()
    expect(closes[1]).toHaveBeenCalledOnce()
  })
})
