import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  DeepSeekHarnessRequestTimeoutError,
  terminateDeepSeekHarnessProcess,
  withDeepSeekHarnessInitializeTimeout,
  withDeepSeekHarnessTimeout,
} from '../../../src/runtime/deepseekharness/process-cleanup'

function makeProcess(exitOn: 'term' | 'kill' | 'never') {
  const proc = new EventEmitter() as EventEmitter & {
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    stdin: { destroy: ReturnType<typeof vi.fn> }
    kill: ReturnType<typeof vi.fn>
  }
  proc.exitCode = null
  proc.signalCode = null
  proc.stdin = { destroy: vi.fn() }
  proc.kill = vi.fn((signal: NodeJS.Signals) => {
    if (
      (exitOn === 'term' && signal === 'SIGTERM') ||
      (exitOn === 'kill' && signal === 'SIGKILL')
    ) {
      queueMicrotask(() => {
        proc.signalCode = signal
        proc.emit('exit', null, signal)
      })
    }
    return true
  })
  return proc
}

describe('DeepSeek Harness process cleanup', () => {
  it('terminates gracefully after closing stdin', async () => {
    const proc = makeProcess('term')

    await terminateDeepSeekHarnessProcess(proc as never, 20)

    expect(proc.stdin.destroy).toHaveBeenCalledOnce()
    expect(proc.kill).toHaveBeenCalledWith('SIGTERM')
    expect(proc.kill).not.toHaveBeenCalledWith('SIGKILL')
  })

  it('escalates to SIGKILL after the grace period', async () => {
    const proc = makeProcess('kill')

    await terminateDeepSeekHarnessProcess(proc as never, 5)

    expect(proc.kill.mock.calls.map((call) => call[0])).toEqual(['SIGTERM', 'SIGKILL'])
  })

  it('keeps normal ACP requests on the 2 second budget', async () => {
    vi.useFakeTimers()
    const result = withDeepSeekHarnessTimeout(new Promise(() => undefined), 'test')
    const rejection = expect(result).rejects.toMatchObject({
      name: 'DeepSeekHarnessRequestTimeoutError',
      message: 'DeepSeek Harness ACP test timed out after 2000ms',
    })

    await vi.advanceTimersByTimeAsync(2_000)
    await rejection
    vi.useRealTimers()
  })

  it('allows 30 seconds for ACP initialize cold startup', async () => {
    vi.useFakeTimers()
    let settled = false
    const result = withDeepSeekHarnessInitializeTimeout(new Promise(() => undefined))
    result.catch(() => {
      settled = true
    })

    await vi.advanceTimersByTimeAsync(10_000)
    expect(settled).toBe(false)

    const rejection = expect(result).rejects.toBeInstanceOf(DeepSeekHarnessRequestTimeoutError)
    await vi.advanceTimersByTimeAsync(20_000)
    await rejection
    expect(settled).toBe(true)
    await expect(result).rejects.toMatchObject({
      message: 'DeepSeek Harness ACP initialize timed out after 30000ms',
    })
    vi.useRealTimers()
  })
})
