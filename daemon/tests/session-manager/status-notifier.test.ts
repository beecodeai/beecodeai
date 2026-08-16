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
      sessionId: string
      observedStatus: 'idle'
    }>()
    const send = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({
      status: 'acknowledged',
      sessionId: 335153,
      observedStatus: 'turn_running',
    })
    const notifier = new StatusNotifier({ send, sleep: async () => undefined })
    notifier.changed(335153, 'idle')
    notifier.changed(335153, 'idle')
    notifier.changed(335153, 'turn_running')
    await flush()
    expect(send).toHaveBeenCalledOnce()
    first.resolve({ status: 'acknowledged', sessionId: 335153, observedStatus: 'idle' })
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
        sessionId: 536641,
        observedStatus: 'idle',
      })
      .mockResolvedValueOnce({ status: 'acknowledged', sessionId: 335153, observedStatus: 'idle' })
    const sleep = vi
      .fn()
      .mockReturnValueOnce(firstSleep.promise)
      .mockReturnValueOnce(secondSleep.promise)
    const notifier = new StatusNotifier({ send, sleep, random: () => 0 })
    notifier.changed(335153, 'idle')
    await flush()
    expect(send).toHaveBeenCalledOnce()
    firstSleep.resolve()
    await flush()
    expect(send).toHaveBeenCalledTimes(2)
    secondSleep.resolve()
    await notifier.waitForIdle(335153)
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('does not let a late acknowledgement clear a newer dirty change', async () => {
    const first = deferred<{
      status: 'acknowledged'
      sessionId: string
      observedStatus: 'idle'
    }>()
    const second = deferred<{
      status: 'acknowledged'
      sessionId: string
      observedStatus: 'turn_running'
    }>()
    const send = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const notifier = new StatusNotifier({ send, sleep: async () => undefined })
    notifier.changed(335153, 'idle')
    await flush()
    notifier.changed(335153, 'turn_running')
    first.resolve({ status: 'acknowledged', sessionId: 335153, observedStatus: 'idle' })
    await flush()
    expect(send).toHaveBeenCalledTimes(2)
    second.resolve({
      status: 'acknowledged',
      sessionId: 335153,
      observedStatus: 'turn_running',
    })
    await notifier.waitForIdle(335153)
  })

  it('reports the acknowledged observation after a valid response', async () => {
    const acknowledged = vi.fn()
    const notifier = new StatusNotifier({
      send: async () => ({
        status: 'acknowledged',
        sessionId: 335153,
        observedStatus: 'ended',
      }),
      sleep: async () => undefined,
      onAcknowledged: acknowledged,
    })

    notifier.changed(335153, 'ended')
    await notifier.waitForIdle(335153)
    expect(acknowledged).toHaveBeenCalledWith(335153, 'ended')
  })

  it('does not release a terminal state from an acknowledgement for a pre-terminal revision', async () => {
    const first = deferred<{
      status: 'acknowledged'
      sessionId: string
      observedStatus: 'ended'
    }>()
    const second = deferred<{
      status: 'acknowledged'
      sessionId: string
      observedStatus: 'ended'
    }>()
    const acknowledged = vi.fn()
    const send = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const notifier = new StatusNotifier({
      send,
      sleep: async () => undefined,
      onAcknowledged: acknowledged,
    })
    notifier.changed(335153, 'preparing')
    await flush()
    notifier.changed(335153, 'ended')
    first.resolve({ status: 'acknowledged', sessionId: 335153, observedStatus: 'ended' })
    await flush()
    expect(acknowledged).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledTimes(2)
    second.resolve({ status: 'acknowledged', sessionId: 335153, observedStatus: 'ended' })
    await notifier.waitForIdle(335153)
    expect(acknowledged).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('retries when acknowledged observation differs from the sent status snapshot', async () => {
    const sleep = deferred<void>()
    const acknowledged = vi.fn()
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        status: 'acknowledged',
        sessionId: 335153,
        observedStatus: 'preparing',
      })
      .mockResolvedValueOnce({ status: 'acknowledged', sessionId: 335153, observedStatus: 'ended' })
    const notifier = new StatusNotifier({
      send,
      sleep: vi.fn(() => sleep.promise),
      random: () => 0,
      onAcknowledged: acknowledged,
    })
    notifier.changed(335153, 'ended')
    await flush()
    expect(acknowledged).not.toHaveBeenCalled()
    sleep.resolve()
    await notifier.waitForIdle(335153)
    expect(send).toHaveBeenCalledTimes(2)
    expect(acknowledged).toHaveBeenCalledWith(335153, 'ended')
  })
})
