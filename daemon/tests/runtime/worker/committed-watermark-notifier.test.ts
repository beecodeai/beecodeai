import { describe, expect, it, vi } from 'vitest'
import { CommittedWatermarkNotifier } from '../../../src/runtime/worker/committed-watermark-notifier'

describe('CommittedWatermarkNotifier', () => {
  it('coalesces concurrent commits to the highest monotonic watermark', async () => {
    let release!: () => void
    const send = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)))
      .mockResolvedValue(undefined)
    const notifier = new CommittedWatermarkNotifier({ send, retryDelaysMs: [] })

    const first = notifier.notify(2)
    const higher = notifier.notify(7)
    const lower = notifier.notify(4)
    release()
    await Promise.all([first, higher, lower])

    expect(send.mock.calls.map(([watermark]) => watermark)).toEqual([2, 7])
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

    await expect(notifier.notify(3)).resolves.toBeUndefined()
    await expect(notifier.notify(4)).resolves.toBeUndefined()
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

    await expect(notifier.notify(3)).resolves.toBeUndefined()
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
    const higher = notifier.notify(4)
    rejectFirst(new Error('daemon unavailable'))
    await Promise.all([first, higher])

    expect(send.mock.calls.map(([watermark]) => watermark)).toEqual([3, 4])
    expect(onError).toHaveBeenCalledOnce()
  })
})
