import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { RuntimeWorkerSupervisor } from '../../../src/runtime/worker/runtime-worker-supervisor'

class FakeChild extends EventEmitter {
  pid = 4312
  kill = vi.fn(() => {
    queueMicrotask(() => this.emit('exit', null, 'SIGKILL'))
    return true
  })
}

describe('RuntimeWorkerSupervisor', () => {
  it('drains an exited worker scope without hard-killing it', async () => {
    const child = new FakeChild()
    const scope = {
      sessionId: 's-drained',
      attachPid: vi.fn().mockResolvedValue(undefined),
      waitUntilEmpty: vi.fn().mockResolvedValue(true),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const supervisor = new RuntimeWorkerSupervisor({
      scope,
      spawn: () => child,
      closeGraceMs: 0,
      signalGraceMs: 0,
    })
    const starting = supervisor.startWhenReady(async () => undefined)
    supervisor.reportReady(43123)
    await starting

    await supervisor.shutdown(async () => undefined)

    expect(scope.waitUntilEmpty).toHaveBeenCalledWith(3_000)
    expect(scope.kill).not.toHaveBeenCalled()
    expect(supervisor.getCleanupOutcome()).toBe('drained')
  })

  it('reports whether a timed-out worker scope hard kill succeeded or failed', async () => {
    const successfulScope = {
      sessionId: 's-hard-kill',
      attachPid: vi.fn().mockResolvedValue(undefined),
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const successful = new RuntimeWorkerSupervisor({
      scope: successfulScope,
      spawn: () => new FakeChild(),
      closeGraceMs: 0,
      signalGraceMs: 0,
    })
    const successfulStart = successful.startWhenReady(async () => undefined)
    successful.reportReady(43123)
    await successfulStart
    await successful.shutdown(async () => undefined)

    expect(successfulScope.kill).toHaveBeenCalledOnce()
    expect(successful.getCleanupOutcome()).toBe('hard-kill-succeeded')

    const failedScope = {
      sessionId: 's-hard-kill-failed',
      attachPid: vi.fn().mockResolvedValue(undefined),
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      kill: vi.fn().mockRejectedValue(new Error('cgroup.kill denied')),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const failed = new RuntimeWorkerSupervisor({
      scope: failedScope,
      spawn: () => new FakeChild(),
      closeGraceMs: 0,
      signalGraceMs: 0,
    })
    const failedStart = failed.startWhenReady(async () => undefined)
    failed.reportReady(43123)
    await failedStart
    await failed.shutdown(async () => undefined)

    expect(failed.getCleanupOutcome()).toBe('hard-kill-failed')
  })

  it('cleans the already-created scope when bootstrap spawn itself throws', async () => {
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn(),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const supervisor = new RuntimeWorkerSupervisor({
      scope,
      spawn: () => {
        throw new Error('ENOENT worker entry')
      },
    })

    await expect(supervisor.spawnBootstrap()).rejects.toThrow('ENOENT worker entry')
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })

  it('preserves the spawn failure when scope cleanup also fails', async () => {
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn(),
      kill: vi.fn().mockRejectedValue(new Error('scope kill failed')),
      close: vi.fn().mockRejectedValue(new Error('scope close failed')),
    }
    const supervisor = new RuntimeWorkerSupervisor({
      scope,
      spawn: () => {
        throw new Error('ENOENT worker entry')
      },
    })

    const error = await supervisor.spawnBootstrap().catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as Error).message).toContain('ENOENT worker entry')
    expect((error as AggregateError).errors).toHaveLength(3)
    expect(scope.close).toHaveBeenCalledOnce()
  })

  it('fails closed before start when attaching the worker root PID fails', async () => {
    const child = new FakeChild()
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn().mockRejectedValue(new Error('cgroup.procs EACCES')),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const spawn = vi.fn(() => child)
    const supervisor = new RuntimeWorkerSupervisor({ scope, spawn })

    await expect(supervisor.spawnBootstrap()).rejects.toThrow('attach worker pid=4312 failed')
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })

  it('waits for the bootstrap child to be reaped before attach failure resolves', async () => {
    const child = new FakeChild()
    let reaped = false
    child.kill.mockImplementation(() => {
      queueMicrotask(() => {
        reaped = true
        child.emit('exit', null, 'SIGKILL')
      })
      return true
    })
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn().mockRejectedValue(new Error('attach failed')),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const supervisor = new RuntimeWorkerSupervisor({ scope, spawn: () => child })

    await expect(supervisor.spawnBootstrap()).rejects.toThrow('attach failed')
    expect(reaped).toBe(true)
  })

  it('does not start until both ready and attach have completed', async () => {
    const child = new FakeChild()
    let finishAttach!: () => void
    const attach = new Promise<void>((resolve) => {
      finishAttach = resolve
    })
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn(() => attach),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const onStart = vi.fn().mockResolvedValue('started')
    const supervisor = new RuntimeWorkerSupervisor({ scope, spawn: () => child })

    const result = supervisor.startWhenReady(onStart)
    supervisor.reportReady(43123)
    await Promise.resolve()
    expect(onStart).not.toHaveBeenCalled()

    finishAttach()
    await expect(result).resolves.toBe('started')
    expect(onStart).toHaveBeenCalledWith(43123)
  })

  it('accepts an idempotent duplicate ready but rejects a conflicting port', async () => {
    const child = new FakeChild()
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn().mockResolvedValue(undefined),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const supervisor = new RuntimeWorkerSupervisor({ scope, spawn: () => child })
    const starting = supervisor.startWhenReady(async () => undefined)

    supervisor.reportReady(43123)
    expect(() => supervisor.reportReady(43123)).not.toThrow()
    expect(() => supervisor.reportReady(43124)).toThrow(/conflicting ready port/)
    await starting
  })

  it('preserves a resume-invalid start response when the Worker exits after replying', async () => {
    const child = new FakeChild()
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn().mockResolvedValue(undefined),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const supervisor = new RuntimeWorkerSupervisor({ scope, spawn: () => child })
    const starting = supervisor.startWhenReady(
      async () => {
        child.emit('exit', 0, null)
        return { status: 'resume-invalid' as const, reason: 'not_found' as const }
      },
      (result) => result.status === 'resume-invalid',
    )
    supervisor.reportReady(43123)

    await expect(starting).resolves.toEqual({ status: 'resume-invalid', reason: 'not_found' })
  })

  it.each([0, 65536, 1.5, Number.NaN])('rejects invalid ready port %s', (port) => {
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn(),
      kill: vi.fn(),
      close: vi.fn(),
    }
    const supervisor = new RuntimeWorkerSupervisor({ scope, spawn: () => new FakeChild() })
    expect(() => supervisor.reportReady(port)).toThrow(/invalid worker port/)
  })

  it('aborts pending controls, performs graceful close, reaps the child, and closes the scope', async () => {
    const child = new FakeChild()
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn().mockResolvedValue(undefined),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const supervisor = new RuntimeWorkerSupervisor({ scope, spawn: () => child })
    const starting = supervisor.startWhenReady(async () => undefined)
    supervisor.reportReady(43123)
    await starting
    await supervisor.activate()
    const closeRequest = vi.fn(async () => {
      child.emit('exit', 0, null)
      return { committedThrough: 9 }
    })

    await expect(supervisor.shutdown(closeRequest)).resolves.toEqual({ committedThrough: 9 })
    expect(supervisor.controlSignal.aborted).toBe(true)
    expect(child.kill).not.toHaveBeenCalled()
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })

  it('detects an exit between /start success and daemon session activation', async () => {
    const child = new FakeChild()
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn().mockResolvedValue(undefined),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const onUnexpectedExit = vi.fn()
    const supervisor = new RuntimeWorkerSupervisor({ scope, spawn: () => child, onUnexpectedExit })
    const starting = supervisor.startWhenReady(async () => undefined)
    supervisor.reportReady(43123)
    await starting

    child.emit('exit', 9, null)

    await expect(supervisor.activate()).rejects.toThrow('code=9')
    expect(onUnexpectedExit).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })

  it('holds startup committed watermarks until daemon projection is activated', async () => {
    const child = new FakeChild()
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn().mockResolvedValue(undefined),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const onMessageCommitted = vi.fn()
    const supervisor = new RuntimeWorkerSupervisor({
      scope,
      spawn: () => child,
      onMessageCommitted,
    })
    const starting = supervisor.startWhenReady(async () => undefined)
    supervisor.reportReady(43123)
    await starting

    supervisor.reportCommitted(3)
    supervisor.reportCommitted(7)
    supervisor.reportCommitted(5)
    expect(onMessageCommitted).not.toHaveBeenCalled()

    await supervisor.activate()
    expect(onMessageCommitted).toHaveBeenCalledOnce()
    expect(onMessageCommitted).toHaveBeenCalledWith(7)

    supervisor.reportCommitted(9)
    expect(onMessageCommitted).toHaveBeenLastCalledWith(9)
  })

  it('kills the scope and reports a running worker that exits unexpectedly', async () => {
    const child = new FakeChild()
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn().mockResolvedValue(undefined),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const onUnexpectedExit = vi.fn().mockResolvedValue(undefined)
    const onScopeCleanup = vi.fn()
    const supervisor = new RuntimeWorkerSupervisor({
      scope,
      spawn: () => child,
      onUnexpectedExit,
      onScopeCleanup,
    })
    const starting = supervisor.startWhenReady(async () => undefined)
    supervisor.reportReady(43123)
    await starting
    await supervisor.activate()

    child.emit('exit', 9, null)

    await vi.waitFor(() => expect(scope.close).toHaveBeenCalledOnce())
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(onScopeCleanup).toHaveBeenCalledWith('s1')
    expect(onUnexpectedExit).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('code=9') }),
    )
  })

  it('treats a child process error as an exit and cleans the attached scope', async () => {
    const child = new FakeChild()
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn().mockResolvedValue(undefined),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const supervisor = new RuntimeWorkerSupervisor({ scope, spawn: () => child })
    const opening = supervisor.startWhenReady(async () => undefined)

    child.emit('error', new Error('worker bootstrap EACCES'))

    await expect(opening).rejects.toThrow('worker bootstrap EACCES')
    await supervisor.shutdown(async () => undefined).catch(() => undefined)
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })

  it('unregisters the scope after a normal shutdown', async () => {
    const child = new FakeChild()
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn().mockResolvedValue(undefined),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const onScopeCleanup = vi.fn()
    const supervisor = new RuntimeWorkerSupervisor({ scope, spawn: () => child, onScopeCleanup })
    const starting = supervisor.startWhenReady(async () => undefined)
    supervisor.reportReady(43123)
    await starting

    await supervisor.shutdown(async () => {
      child.emit('exit', 0, null)
    })

    expect(onScopeCleanup).toHaveBeenCalledOnce()
    expect(onScopeCleanup).toHaveBeenCalledWith('s1')
  })

  it('escalates to SIGTERM and SIGKILL when the worker does not exit after close', async () => {
    vi.useFakeTimers()
    const child = new FakeChild()
    child.kill.mockImplementation((signal) => {
      if (signal === 'SIGKILL') queueMicrotask(() => child.emit('exit', null, 'SIGKILL'))
      return true
    })
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn().mockResolvedValue(undefined),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const supervisor = new RuntimeWorkerSupervisor({
      scope,
      spawn: () => child,
      closeGraceMs: 10,
      signalGraceMs: 10,
    })
    const starting = supervisor.startWhenReady(async () => undefined)
    supervisor.reportReady(43123)
    await starting

    const shutdown = supervisor.shutdown(async () => ({ committedThrough: 3 }))
    await vi.advanceTimersByTimeAsync(25)
    await shutdown

    expect(child.kill.mock.calls.map(([signal]) => signal)).toEqual(['SIGTERM', 'SIGKILL'])
    expect(scope.close).toHaveBeenCalledOnce()
    vi.useRealTimers()
  })

  it('rejects a bootstrap child without a PID before it can report ready', async () => {
    const child = new FakeChild()
    child.pid = undefined as never
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn(),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const supervisor = new RuntimeWorkerSupervisor({ scope, spawn: () => child })

    await expect(supervisor.spawnBootstrap()).rejects.toThrow('without a PID')
    expect(scope.attachPid).not.toHaveBeenCalled()
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('rejects when the worker never reports ready before readyTimeoutMs', async () => {
    const child = new FakeChild()
    const scope = {
      sessionId: 's1',
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      attachPid: vi.fn().mockResolvedValue(undefined),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const supervisor = new RuntimeWorkerSupervisor({
      scope,
      spawn: () => child,
      readyTimeoutMs: 30,
    })

    await expect(supervisor.startWhenReady(async () => 'never')).rejects.toThrow(
      'worker ready timed out for session s1',
    )

    // ready 超时后 child 已 spawn+attach；调用方（runtime-worker-factory catch）负责 shutdown 清理。
    await supervisor.shutdown(async () => undefined).catch(() => undefined)

    // performShutdown 先发 SIGTERM；FakeChild.kill 立即 emit exit，无需升级到 SIGKILL。
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })
})
