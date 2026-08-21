import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }))

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  return { ...actual, spawn: spawnMock }
})

import { runLoginShellProcess } from '../../src/services/login-shell'

class FakeChild extends EventEmitter {
  readonly pid = 4310
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly kill = vi.fn(() => true)
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  spawnMock.mockReset()
})

describe('runLoginShellProcess lifecycle', () => {
  it('does not rewrite a completed command as timeout while its process group drains', async () => {
    vi.useFakeTimers()
    const child = new FakeChild()
    spawnMock.mockReturnValue(child)
    let probes = 0
    vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 0) {
        probes += 1
        if (probes >= 3) {
          const error = new Error('process group not found') as NodeJS.ErrnoException
          error.code = 'ESRCH'
          throw error
        }
      }
      return true
    })

    const running = runLoginShellProcess({
      cwd: process.cwd(),
      executable: '/bin/true',
      timeoutMs: 5,
      captureStdout: true,
      resolvedEnv: {},
      label: 'cleanup-after-exit-test',
    })
    const outcome = running.then(
      (value) => ({ status: 'resolved' as const, value }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    )
    await Promise.resolve()
    child.emit('exit', 0, null)
    child.emit('close', 0, null)

    await vi.runAllTimersAsync()

    await expect(outcome).resolves.toEqual({ status: 'resolved', value: Buffer.alloc(0) })
  })

  it('reports cleanup failure without waiting for stdio close', async () => {
    vi.useFakeTimers()
    const child = new FakeChild()
    spawnMock.mockReturnValue(child)
    vi.spyOn(process, 'kill').mockImplementation(() => {
      const error = new Error('operation not permitted') as NodeJS.ErrnoException
      error.code = 'EPERM'
      throw error
    })

    const running = runLoginShellProcess({
      cwd: process.cwd(),
      executable: '/bin/true',
      timeoutMs: 1_000,
      resolvedEnv: {},
      label: 'cleanup-failure-test',
    })
    const outcome = running.then(
      (value) => ({ status: 'resolved' as const, value }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    )
    await Promise.resolve()
    child.emit('exit', 0, null)
    setTimeout(() => child.emit('close', 0, null), 20)
    const beforeClose = Promise.race([
      outcome,
      new Promise<{ status: 'pending' }>((resolve) => {
        setTimeout(() => resolve({ status: 'pending' }), 5)
      }),
    ])

    await vi.advanceTimersByTimeAsync(5)
    const earlyOutcome = await beforeClose
    await vi.advanceTimersByTimeAsync(15)
    await outcome

    expect(earlyOutcome).toMatchObject({
      status: 'rejected',
      error: {
        kind: 'cleanup',
        message: expect.stringContaining('operation not permitted'),
        details: { cleanupCode: 'EPERM' },
      },
    })
  })

  it('keeps the original exit result and stderr in a cleanup failure', async () => {
    const child = new FakeChild()
    spawnMock.mockReturnValue(child)
    vi.spyOn(process, 'kill').mockImplementation(() => {
      const error = new Error('operation not permitted') as NodeJS.ErrnoException
      error.code = 'EPERM'
      throw error
    })

    const running = runLoginShellProcess({
      cwd: process.cwd(),
      executable: '/bin/false',
      timeoutMs: 1_000,
      captureStderr: true,
      resolvedEnv: {},
      label: 'cleanup-diagnostic-test',
    })
    await Promise.resolve()
    child.stderr.write('command diagnostic\n')
    child.emit('exit', 7, null)

    await expect(running).rejects.toMatchObject({
      kind: 'cleanup',
      details: {
        exitCode: 7,
        signal: null,
        cleanupCode: 'EPERM',
        stderr: Buffer.from('command diagnostic\n'),
      },
    })
  })

  it('reports a bounded cleanup timeout without waiting for stdio close', async () => {
    vi.useFakeTimers()
    const child = new FakeChild()
    spawnMock.mockReturnValue(child)
    vi.spyOn(process, 'kill').mockReturnValue(true)

    const running = runLoginShellProcess({
      cwd: process.cwd(),
      executable: '/bin/true',
      timeoutMs: 5_000,
      resolvedEnv: {},
      label: 'cleanup-timeout-test',
    })
    const outcome = running.then(
      (value) => ({ status: 'resolved' as const, value }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    )
    await Promise.resolve()
    child.emit('exit', 0, null)

    await vi.advanceTimersByTimeAsync(1_010)

    await expect(outcome).resolves.toMatchObject({
      status: 'rejected',
      error: {
        kind: 'cleanup',
        message: expect.stringContaining('survived SIGKILL'),
        details: { exitCode: 0 },
      },
    })
  })

  it('does not hide a process-group signal failure behind the timeout result', async () => {
    vi.useFakeTimers()
    const child = new FakeChild()
    spawnMock.mockReturnValue(child)
    vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      const error = new Error(
        signal === 0 ? 'process group not found' : 'operation not permitted',
      ) as NodeJS.ErrnoException
      error.code = signal === 0 ? 'ESRCH' : 'EPERM'
      throw error
    })

    const running = runLoginShellProcess({
      cwd: process.cwd(),
      executable: '/bin/sleep',
      args: ['30'],
      timeoutMs: 5,
      resolvedEnv: {},
      label: 'timeout-signal-failure-test',
    })
    const outcome = running.then(
      (value) => ({ status: 'resolved' as const, value }),
      (error: unknown) => ({ status: 'rejected' as const, error }),
    )
    await Promise.resolve()

    await vi.advanceTimersByTimeAsync(5)
    child.emit('exit', null, 'SIGKILL')
    child.emit('close', null, 'SIGKILL')

    await expect(outcome).resolves.toMatchObject({
      status: 'rejected',
      error: {
        kind: 'cleanup',
        message: expect.stringContaining('operation not permitted'),
        details: { cleanupCode: 'EPERM', originalKind: 'timeout' },
      },
    })
  })
})
