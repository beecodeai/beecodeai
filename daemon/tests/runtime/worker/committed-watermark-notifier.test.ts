import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommittedWatermarkNotifier } from '../../../src/runtime/worker/committed-watermark-notifier'

describe('CommittedWatermarkNotifier', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('coalesces every commit inside the fixed window into one highest-watermark send', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const notifier = new CommittedWatermarkNotifier({ send, retryDelaysMs: [] })

    const pending = Promise.all([notifier.notify(2), notifier.notify(7), notifier.notify(4)])
    await vi.advanceTimersByTimeAsync(1000)
    await pending

    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(7)
  })

  it('logs a failed notification without rejecting and retries later watermarks', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error('daemon unavailable'))
      .mockRejectedValueOnce(new Error('daemon unavailable'))
      .mockRejectedValueOnce(new Error('daemon unavailable'))
      .mockResolvedValue(undefined)
    const onError = vi.fn()
    const notifier = new CommittedWatermarkNotifier({
      send,
      retryDelaysMs: [0, 0],
      onError,
    })

    const first = notifier.notify(3)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(first).resolves.toBeUndefined()

    const second = notifier.notify(4)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(second).resolves.toBeUndefined()

    expect(send.mock.calls.map(([watermark]) => watermark)).toEqual([3, 3, 3, 4])
    expect(onError).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'daemon unavailable' }))
  })

  it('rejects invalid watermarks before contacting the daemon', async () => {
    const send = vi.fn()
    const notifier = new CommittedWatermarkNotifier({ send, retryDelaysMs: [] })

    await expect(notifier.notify(-1)).rejects.toThrow(/invalid committed watermark/)
    expect(send).not.toHaveBeenCalled()
  })

  it('does not retry deterministic callback errors', async () => {
    const error = Object.assign(new Error('unknown worker instance'), {
      code: 'SessionNotFound',
      retryable: false,
    })
    const send = vi.fn().mockRejectedValue(error)
    const onError = vi.fn()
    const notifier = new CommittedWatermarkNotifier({
      send,
      retryDelaysMs: [0, 0, 0],
      onError,
    })

    const pending = notifier.notify(3)
    await vi.advanceTimersByTimeAsync(1000)
    await expect(pending).resolves.toBeUndefined()
    expect(send).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledWith(error)
  })

  it('does not lose a higher watermark arriving while a lower one fails', async () => {
    let rejectFirst!: (error: Error) => void
    const send = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => (rejectFirst = reject)))
      .mockResolvedValue(undefined)
    const onError = vi.fn()
    const notifier = new CommittedWatermarkNotifier({ send, retryDelaysMs: [], onError })

    const first = notifier.notify(3)
    await vi.advanceTimersByTimeAsync(1000) // window elapses; send(3) starts and stays pending
    const higher = notifier.notify(4) // arrives while the lower send is still in flight
    rejectFirst(new Error('daemon unavailable'))
    await vi.advanceTimersByTimeAsync(1000) // next window before retrying with the higher target
    await Promise.all([first, higher])

    expect(send.mock.calls.map(([watermark]) => watermark)).toEqual([3, 4])
    expect(onError).toHaveBeenCalledOnce()
  })
})
