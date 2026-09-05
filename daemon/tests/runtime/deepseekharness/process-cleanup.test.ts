import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  DeepSeekHarnessRequestTimeoutError,
  terminateDeepSeekHarnessProcess,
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

  it('reports a bounded ACP request timeout', async () => {
    await expect(
      withDeepSeekHarnessTimeout(new Promise(() => undefined), 'test', 1),
    ).rejects.toBeInstanceOf(DeepSeekHarnessRequestTimeoutError)
  })
})
