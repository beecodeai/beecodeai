import { describe, expect, it, vi } from 'vitest'
import { WorkerRuntimeSessionHandle } from '../../../src/runtime/worker/worker-runtime-session-handle'

describe('WorkerRuntimeSessionHandle', () => {
  it('forwards input and preserves the worker accepted disposition', async () => {
    const request = vi.fn().mockResolvedValue({ disposition: 'steered-turn' })
    const handle = new WorkerRuntimeSessionHandle('pi-native-id', request)

    await expect(handle.prompt({ text: 'continue from the committed event' })).resolves.toEqual({
      disposition: 'steered-turn',
    })
    expect(request).toHaveBeenCalledWith('/input', { text: 'continue from the committed event' })
  })

  it('uses the dedicated worker control endpoints', async () => {
    const request = vi
      .fn()
      .mockResolvedValue({ status: 'unavailable', reason: 'no_data', message: 'none' })
    const handle = new WorkerRuntimeSessionHandle('pi-native-id', request)

    await handle.interrupt()
    await handle.getContextUsage()
    await handle.close()

    expect(request.mock.calls.map(([path]) => path)).toEqual([
      '/interrupt',
      '/contextUsage',
      '/close',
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
})
