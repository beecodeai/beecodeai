import { describe, expect, it, vi } from 'vitest'
import { WorkerRuntimeSessionHandle } from '../../../src/runtime/worker/worker-runtime-session-handle'

describe('WorkerRuntimeSessionHandle', () => {
  it('forwards input and preserves the worker accepted disposition', async () => {
    const request = vi.fn().mockResolvedValue({ disposition: 'accepted' })
    const handle = new WorkerRuntimeSessionHandle('pi-native-id', request)

    await expect(
      handle.prompt({ inputId: 'handle:1', text: 'continue from the committed event' }),
    ).resolves.toEqual({
      disposition: 'accepted',
    })
    expect(request).toHaveBeenCalledWith('/api/worker/input', {
      inputId: 'handle:1',
      text: 'continue from the committed event',
    })
  })

  it('uses the dedicated worker control endpoints', async () => {
    const request = vi
      .fn()
      .mockResolvedValue({ status: 'unavailable', reason: 'no_data', message: 'none' })
    const handle = new WorkerRuntimeSessionHandle('pi-native-id', request)

    await handle.interrupt()
    await handle.getContextUsage()
    await handle.getRuntimeInfo()
    await handle.close()

    expect(request.mock.calls.map(([path]) => path)).toEqual([
      '/api/worker/interrupt',
      '/api/worker/contextUsage',
      '/api/worker/runtimeInfo',
      '/api/worker/close',
    ])
  })

  it('exposes the supervisor cleanup outcome after close', async () => {
    const handle = new WorkerRuntimeSessionHandle(
      'pi-native-id',
      vi.fn().mockResolvedValue(null),
      () => 'hard-kill-succeeded',
    )

    await handle.close()

    expect(handle.getCleanupOutcome()).toBe('hard-kill-succeeded')
  })

  it('forwards close context to the Worker terminal writer', async () => {
    const request = vi.fn().mockResolvedValue(null)
    const handle = new WorkerRuntimeSessionHandle('pi-native-id', request)
    const context = {
      closeInfo: {
        closeCause: 'resource_killed' as const,
        status: 'turn-running' as const,
        lastActiveAt: 40,
        lastTurnAt: 30,
        lastRuntimeOutputAt: 20,
      },
      details: { dimension: 'memory' },
    }

    await handle.close(context)

    expect(request).toHaveBeenCalledWith('/api/worker/close', context)
  })
})
