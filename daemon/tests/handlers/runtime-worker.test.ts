import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  handleRuntimeWorkerMessageCommitted,
  handleRuntimeWorkerReady,
} from '../../src/handlers/runtime-worker'
import { runtimeWorkerRegistry } from '../../src/runtime/worker/runtime-worker-registry'

const registered: string[] = []

afterEach(() => {
  for (const sessionId of registered.splice(0)) runtimeWorkerRegistry.unregister(sessionId)
})

describe('runtimeWorker daemon callbacks', () => {
  it('routes a validated ready callback to the matching supervisor', async () => {
    const supervisor = { reportReady: vi.fn(), reportCommitted: vi.fn() }
    runtimeWorkerRegistry.register('s1', supervisor)
    registered.push('s1')

    await expect(
      handleRuntimeWorkerReady(
        { registry: {} as never, requestId: 'r1' },
        {
          sessionId: 's1',
          port: 43123,
        },
      ),
    ).resolves.toBeNull()
    expect(supervisor.reportReady).toHaveBeenCalledWith(43123)
  })

  it('rejects unknown sessions and invalid ports explicitly', async () => {
    await expect(
      handleRuntimeWorkerReady(
        { registry: {} as never, requestId: 'r1' },
        {
          sessionId: 'missing',
          port: 43123,
        },
      ),
    ).rejects.toThrow(/not found/i)
    await expect(
      handleRuntimeWorkerReady(
        { registry: {} as never, requestId: 'r1' },
        {
          sessionId: 's1',
          port: 0,
        },
      ),
    ).rejects.toThrow(/runtimeWorker\/ready/)
  })

  it('projects a committed watermark through the active daemon registry', async () => {
    const supervisor = { reportReady: vi.fn(), reportCommitted: vi.fn() }
    runtimeWorkerRegistry.register('s1', supervisor)
    registered.push('s1')
    await expect(
      handleRuntimeWorkerMessageCommitted(
        { registry: {} as never, requestId: 'r1' },
        { sessionId: 's1', committedThrough: 17 },
      ),
    ).resolves.toBeNull()
    expect(supervisor.reportCommitted).toHaveBeenCalledWith(17)
  })
})
