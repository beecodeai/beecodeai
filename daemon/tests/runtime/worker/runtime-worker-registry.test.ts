import { describe, expect, it, vi } from 'vitest'
import { RuntimeWorkerRegistry } from '../../../src/runtime/worker/runtime-worker-registry'

function supervisor() {
  return {
    attach: vi.fn(),
    bootstrap: vi.fn(),
    reportStartupResult: vi.fn(),
    reportCommitted: vi.fn(),
    terminateForAcceptance: vi.fn(async () => undefined),
  }
}

describe('RuntimeWorkerRegistry acceptance termination', () => {
  it('terminates only the currently owned Worker instance for a Session', async () => {
    const registry = new RuntimeWorkerRegistry()
    const owned = supervisor()
    registry.register(335153, owned, 'worker-instance-1')

    await expect(registry.terminateForAcceptance(335153)).resolves.toEqual({
      sessionId: 335153,
      instanceId: 'worker-instance-1',
    })
    expect(owned.terminateForAcceptance).toHaveBeenCalledOnce()
  })

  it('rejects an unknown Session instead of reporting a false injection', async () => {
    const registry = new RuntimeWorkerRegistry()

    await expect(registry.terminateForAcceptance(335153)).rejects.toThrow(
      'runtime worker not found for session 335153',
    )
  })

  it('does not terminate a replacement Worker for a stale expected instance', async () => {
    const registry = new RuntimeWorkerRegistry()
    const replacement = supervisor()
    registry.register(335153, replacement, 'worker-instance-2')

    await expect(registry.terminateForAcceptance(335153, 'worker-instance-1')).rejects.toThrow(
      'runtime worker instance changed for session 335153',
    )
    expect(replacement.terminateForAcceptance).not.toHaveBeenCalled()
  })
})
