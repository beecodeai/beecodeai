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

  it('retries a failed notification and exposes persistent daemon failure', async () => {
    const send = vi.fn().mockRejectedValue(new Error('daemon unavailable'))
    const onFatal = vi.fn()
    const notifier = new CommittedWatermarkNotifier({
      send,
      retryDelaysMs: [0, 0],
      onFatal,
    })

    await expect(notifier.notify(3)).rejects.toThrow('daemon unavailable')
    expect(send).toHaveBeenCalledTimes(3)
    expect(onFatal).toHaveBeenCalledOnce()
  })

  it('rejects invalid watermarks before contacting the daemon', async () => {
    const send = vi.fn()
    const notifier = new CommittedWatermarkNotifier({ send, retryDelaysMs: [] })

    await expect(notifier.notify(-1)).rejects.toThrow(/invalid committed watermark/)
    expect(send).not.toHaveBeenCalled()
  })
})
