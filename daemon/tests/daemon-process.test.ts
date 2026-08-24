import { describe, expect, it, vi } from 'vitest'
import { runDaemonProcess, scheduleAbnormalExit } from '../src/daemon-process'

function harness() {
  const listeners = new Map<string, (...args: never[]) => void>()
  const processLike = {
    on: vi.fn((event: string, listener: (...args: never[]) => void) =>
      listeners.set(event, listener),
    ),
    exit: vi.fn(),
  }
  const daemon = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  return { daemon, listeners, processLike }
}

describe('runDaemonProcess', () => {
  it('shares one shutdown for duplicate signals', async () => {
    const { daemon, listeners, processLike } = harness()
    runDaemonProcess(daemon, processLike)
    listeners.get('SIGINT')?.()
    listeners.get('SIGTERM')?.()
    await vi.waitFor(() => expect(processLike.exit).toHaveBeenCalledWith(0))
    expect(daemon.stop).toHaveBeenCalledOnce()
  })

  it('exits with failure when startup fails', async () => {
    const { daemon, processLike } = harness()
    daemon.start.mockRejectedValueOnce(new Error('start failed'))
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    runDaemonProcess(daemon, processLike)
    await vi.waitFor(() => expect(processLike.exit).toHaveBeenCalledWith(1))
    expect(consoleSpy).toHaveBeenCalledWith('Failed to start daemon:', expect.any(Error))
    consoleSpy.mockRestore()
  })
})

describe('scheduleAbnormalExit', () => {
  it('defers a non-zero process exit until the current response turn has returned', () => {
    const exit = vi.fn()
    let deferred!: () => void

    scheduleAbnormalExit({ exit } as never, (callback) => {
      deferred = callback
    })

    expect(exit).not.toHaveBeenCalled()
    deferred()
    expect(exit).toHaveBeenCalledWith(1)
  })
})
