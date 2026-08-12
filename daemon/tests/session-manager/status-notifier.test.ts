import { describe, expect, it, vi } from 'vitest'
import { StatusNotifier } from '../../src/session-manager/status-notifier'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flush() {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

describe('StatusNotifier', () => {
  it('allows only one request in flight and merges repeated changes into one pending send', async () => {
    const first = deferred<{
      status: 'acknowledged'
      session_id: string
      observed_status: 'idle'
    }>()
    const send = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({
      status: 'acknowledged',
      session_id: 's1',
      observed_status: 'turn_running',
    })
    const notifier = new StatusNotifier({ send, sleep: async () => undefined })
    notifier.changed('s1')
    notifier.changed('s1')
    notifier.changed('s1')
    await flush()
    expect(send).toHaveBeenCalledOnce()
    first.resolve({ status: 'acknowledged', session_id: 's1', observed_status: 'idle' })
    await flush()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('retries transport failures and malformed acknowledgements without losing dirty state', async () => {
    const firstSleep = deferred<void>()
    const secondSleep = deferred<void>()
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({
        status: 'acknowledged',
        session_id: 'other',
        observed_status: 'idle',
      })
      .mockResolvedValueOnce({ status: 'acknowledged', session_id: 's1', observed_status: 'idle' })
    const sleep = vi
      .fn()
      .mockReturnValueOnce(firstSleep.promise)
      .mockReturnValueOnce(secondSleep.promise)
    const notifier = new StatusNotifier({ send, sleep, random: () => 0 })
    notifier.changed('s1')
    await flush()
    expect(send).toHaveBeenCalledOnce()
    firstSleep.resolve()
    await flush()
    expect(send).toHaveBeenCalledTimes(2)
    secondSleep.resolve()
    await notifier.waitForIdle('s1')
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('does not let a late acknowledgement clear a newer dirty change', async () => {
    const first = deferred<{
      status: 'acknowledged'
      session_id: string
      observed_status: 'idle'
    }>()
    const second = deferred<{
      status: 'acknowledged'
      session_id: string
      observed_status: 'turn_running'
    }>()
    const send = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const notifier = new StatusNotifier({ send, sleep: async () => undefined })
    notifier.changed('s1')
    await flush()
    notifier.changed('s1')
    first.resolve({ status: 'acknowledged', session_id: 's1', observed_status: 'idle' })
    await flush()
    expect(send).toHaveBeenCalledTimes(2)
    second.resolve({
      status: 'acknowledged',
      session_id: 's1',
      observed_status: 'turn_running',
    })
    await notifier.waitForIdle('s1')
  })

  it('reports the acknowledged observation after a valid response', async () => {
    const acknowledged = vi.fn()
    const notifier = new StatusNotifier({
      send: async () => ({
        status: 'acknowledged',
        session_id: 's1',
        observed_status: 'ended',
      }),
      sleep: async () => undefined,
      onAcknowledged: acknowledged,
    })

    notifier.changed('s1')
    await notifier.waitForIdle('s1')
    expect(acknowledged).toHaveBeenCalledWith('s1', 'ended')
  })
})
