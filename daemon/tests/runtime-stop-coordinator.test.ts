import { describe, expect, it, vi } from 'vitest'
import { RuntimeStopCoordinator } from '../src/computer/runtime-stop-coordinator'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
describe('RuntimeStopCoordinator', () => {
  it('shares one in-flight drain and reports failed active runtimes', async () => {
    const gate = deferred()
    let active = ['s1', 's2']
    const close = vi.fn(async (id: string) => {
      if (id === 's1') await gate.promise
      else throw new Error('failed')
    })
    const c = new RuntimeStopCoordinator({ listActive: () => active, close })
    const first = c.drain('computer_deleted')
    const second = c.drain('daemon_shutdown')
    expect(close).toHaveBeenCalledTimes(2)
    gate.resolve()
    active = ['s2']
    await expect(first).resolves.toEqual([{ id: 's2', message: 'failed' }])
    await expect(second).resolves.toEqual([{ id: 's2', message: 'failed' }])
  })
  it('returns success only after the active set is empty', async () => {
    let active = ['s1']
    const c = new RuntimeStopCoordinator({
      listActive: () => active,
      close: async () => {
        active = []
      },
    })
    await expect(c.drain('computer_deleted')).resolves.toEqual([])
  })
})
