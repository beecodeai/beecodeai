import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  RuntimeWorkerFaultInjectionUnavailableError,
  RuntimeWorkerSupervisor,
} from '../../../src/runtime/worker/runtime-worker-supervisor'
import type {
  WorkerStartConfig,
  WorkerStartupResult,
} from '../../../src/runtime/worker/worker-protocol'

class FakeChild extends EventEmitter {
  pid = 4312
  kill = vi.fn(() => {
    queueMicrotask(() => this.emit('exit', null, 'SIGKILL'))
    return true
  })
}

const startConfig: WorkerStartConfig = {
  runtimeType: 'pi',
  sessionId: 335153,
  taskId: 1013,
  agentId: 603396,
  serverUrl: 'https://server.example.test',
  daemonUrl: 'http://127.0.0.1:9689',
  cliBinDir: '/version',
  workdir: '/workdir',
  messageStorePath: '/sessions/s1.sqlite',
}

function makeScope(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 335153,
    attachPid: vi.fn().mockResolvedValue(undefined),
    waitUntilEmpty: vi.fn().mockResolvedValue(false),
    kill: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
}

function makeSupervisor(
  child = new FakeChild(),
  scope = makeScope(),
  options: Record<string, unknown> = {},
) {
  return {
    child,
    scope,
    supervisor: new RuntimeWorkerSupervisor({
      scope,
      startConfig,
      spawn: () => child,
      ...options,
    }),
  }
}

async function completeStartup(
  supervisor: RuntimeWorkerSupervisor,
  result: WorkerStartupResult = {
    status: 'started',
    sessionId: 335153,
    runtimeSessionId: 'pi-native-1',
  },
) {
  const startup = supervisor.start()
  await supervisor.attach(4312)
  await supervisor.bootstrap(43123)
  supervisor.reportStartupResult(result)
  return startup
}

describe('RuntimeWorkerSupervisor', () => {
  it('attaches only when the gate requests it, then returns config from bootstrap', async () => {
    const { scope, supervisor } = makeSupervisor()
    const startup = supervisor.start()
    expect(scope.attachPid).not.toHaveBeenCalled()
    await supervisor.attach(4312)
    expect(scope.attachPid).toHaveBeenCalledWith(4312)
    await expect(supervisor.bootstrap(43123)).resolves.toEqual(startConfig)
    supervisor.reportStartupResult({
      status: 'started',
      sessionId: 335153,
      runtimeSessionId: 'pi-native-1',
    })
    await expect(startup).resolves.toEqual({
      port: 43123,
      result: {
        status: 'started',
        sessionId: 335153,
        runtimeSessionId: 'pi-native-1',
      },
    })
  })

  it('rejects an attach callback for a PID other than the spawned child', async () => {
    const { supervisor } = makeSupervisor()
    void supervisor.start().catch(() => undefined)
    await expect(supervisor.attach(9999)).rejects.toThrow(/PID mismatch/)
  })

  it('does not bootstrap before attach has completed', async () => {
    let finishAttach!: () => void
    const scope = makeScope({
      attachPid: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishAttach = resolve
          }),
      ),
    })
    const { supervisor } = makeSupervisor(new FakeChild(), scope)
    void supervisor.start().catch(() => undefined)
    const attaching = supervisor.attach(4312)
    await expect(supervisor.bootstrap(43123)).rejects.toThrow(/not attached/)
    finishAttach()
    await attaching
    await expect(supervisor.bootstrap(43123)).resolves.toEqual(startConfig)
  })

  it('rejects startupResult before bootstrap', async () => {
    const { supervisor } = makeSupervisor()
    void supervisor.start().catch(() => undefined)
    await supervisor.attach(4312)

    expect(() =>
      supervisor.reportStartupResult({
        status: 'started',
        sessionId: 335153,
        runtimeSessionId: 'pi-native-1',
      }),
    ).toThrow(/not bootstrapped/)
  })

  it('fails closed and reaps the gate when attach fails', async () => {
    let reaped = false
    const child = new FakeChild()
    child.kill.mockImplementation(() => {
      queueMicrotask(() => {
        reaped = true
        child.emit('exit', null, 'SIGKILL')
      })
      return true
    })
    const scope = makeScope({
      attachPid: vi.fn().mockRejectedValue(new Error('cgroup.procs EACCES')),
    })
    const { supervisor } = makeSupervisor(child, scope)
    void supervisor.start().catch(() => undefined)

    await expect(supervisor.attach(4312)).rejects.toThrow('attach worker pid=4312 failed')
    expect(reaped).toBe(true)
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })

  it('accepts duplicate attach/bootstrap for the same identity and port but rejects conflicts', async () => {
    const { scope, supervisor } = makeSupervisor()
    void supervisor.start().catch(() => undefined)
    await supervisor.attach(4312)
    await supervisor.attach(4312)
    expect(scope.attachPid).toHaveBeenCalledOnce()
    await supervisor.bootstrap(43123)
    await expect(supervisor.bootstrap(43123)).resolves.toEqual(startConfig)
    await expect(supervisor.bootstrap(43124)).rejects.toThrow(/conflicting.*port/)
  })

  it.each([0, 65536, 1.5, Number.NaN])('rejects invalid bootstrap port %s', async (port) => {
    const { supervisor } = makeSupervisor()
    void supervisor.start().catch(() => undefined)
    await supervisor.attach(4312)
    await expect(supervisor.bootstrap(port)).rejects.toThrow(/invalid worker port/)
  })

  it('preserves resume-invalid when the Worker exits immediately after reporting it', async () => {
    const { child, supervisor } = makeSupervisor()
    const startup = supervisor.start()
    await supervisor.attach(4312)
    await supervisor.bootstrap(43123)
    supervisor.reportStartupResult({
      status: 'resume-invalid',
      sessionId: 335153,
      reason: 'not_found',
      message: 'missing',
    })
    child.emit('exit', 0, null)
    await expect(startup).resolves.toEqual({
      port: 43123,
      result: {
        status: 'resume-invalid',
        sessionId: 335153,
        reason: 'not_found',
        message: 'missing',
      },
    })
  })

  it('cleans the already-created scope when spawning the gate throws', async () => {
    const scope = makeScope()
    const supervisor = new RuntimeWorkerSupervisor({
      scope,
      startConfig,
      spawn: () => {
        throw new Error('ENOENT worker gate')
      },
    })
    await expect(supervisor.start()).rejects.toThrow('ENOENT worker gate')
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })

  it('preserves spawn failure when scope cleanup also fails', async () => {
    const scope = makeScope({
      kill: vi.fn().mockRejectedValue(new Error('scope kill failed')),
      close: vi.fn().mockRejectedValue(new Error('scope close failed')),
    })
    const supervisor = new RuntimeWorkerSupervisor({
      scope,
      startConfig,
      spawn: () => {
        throw new Error('ENOENT worker gate')
      },
    })
    const error = await supervisor.start().catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as Error).message).toContain('ENOENT worker gate')
    expect((error as AggregateError).errors).toHaveLength(3)
  })

  it('drains an exited worker scope without hard-killing it', async () => {
    const scope = makeScope({ waitUntilEmpty: vi.fn().mockResolvedValue(true) })
    const { supervisor } = makeSupervisor(new FakeChild(), scope, {
      closeGraceMs: 0,
      signalGraceMs: 0,
    })
    await completeStartup(supervisor)
    await supervisor.shutdown(async () => undefined)
    expect(scope.waitUntilEmpty).toHaveBeenCalledWith(3_000)
    expect(scope.kill).not.toHaveBeenCalled()
    expect(supervisor.getCleanupOutcome()).toBe('drained')
  })

  it('reports whether a timed-out scope hard kill succeeded or failed', async () => {
    const success = makeSupervisor()
    await completeStartup(success.supervisor)
    await success.supervisor.shutdown(async () => undefined)
    expect(success.scope.kill).toHaveBeenCalledOnce()
    expect(success.supervisor.getCleanupOutcome()).toBe('hard-kill-succeeded')

    const failedScope = makeScope({
      kill: vi.fn().mockRejectedValue(new Error('cgroup.kill denied')),
    })
    const failed = makeSupervisor(new FakeChild(), failedScope)
    await completeStartup(failed.supervisor)
    await failed.supervisor.shutdown(async () => undefined)
    expect(failed.supervisor.getCleanupOutcome()).toBe('hard-kill-failed')
  })

  it('aborts controls, gracefully closes, reaps the child, and closes the scope', async () => {
    const { child, scope, supervisor } = makeSupervisor()
    await completeStartup(supervisor)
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

  it('detects an exit between startupResult success and daemon activation', async () => {
    const onUnexpectedExit = vi.fn()
    const { child, scope, supervisor } = makeSupervisor(new FakeChild(), makeScope(), {
      onUnexpectedExit,
    })
    await completeStartup(supervisor)
    child.emit('exit', 9, null)
    await expect(supervisor.activate()).rejects.toThrow('code=9')
    expect(onUnexpectedExit).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })

  it('holds startup committed watermarks until daemon projection is activated', async () => {
    const onMessageCommitted = vi.fn()
    const { supervisor } = makeSupervisor(new FakeChild(), makeScope(), { onMessageCommitted })
    await completeStartup(supervisor)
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

  it('kills the scope and reports a running Worker that exits unexpectedly', async () => {
    const onUnexpectedExit = vi.fn().mockResolvedValue(undefined)
    const onScopeCleanup = vi.fn()
    const { child, scope, supervisor } = makeSupervisor(new FakeChild(), makeScope(), {
      onUnexpectedExit,
      onScopeCleanup,
    })
    await completeStartup(supervisor)
    await supervisor.activate()
    child.emit('exit', 9, null)
    await vi.waitFor(() => expect(scope.close).toHaveBeenCalledOnce())
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(onScopeCleanup).toHaveBeenCalledWith(335153)
    expect(onUnexpectedExit).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('code=9') }),
    )
  })

  it('injects an abnormal Worker exit without entering graceful shutdown', async () => {
    let finishUnexpectedExit!: () => void
    const onUnexpectedExit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishUnexpectedExit = resolve
        }),
    )
    const onAcceptanceTerminationStarted = vi.fn()
    const { child, scope, supervisor } = makeSupervisor(new FakeChild(), makeScope(), {
      onUnexpectedExit,
      onAcceptanceTerminationStarted,
    })
    await completeStartup(supervisor)
    await supervisor.activate()

    let terminated = false
    const termination = supervisor.terminateForAcceptance().then(() => {
      terminated = true
    })
    await vi.waitFor(() => expect(onUnexpectedExit).toHaveBeenCalledOnce())

    expect(terminated).toBe(false)
    expect(onAcceptanceTerminationStarted).toHaveBeenCalledOnce()
    expect(child.kill).toHaveBeenCalledOnce()
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(scope.close).toHaveBeenCalledOnce()
    finishUnexpectedExit()
    await termination
    expect(terminated).toBe(true)
  })

  it('preserves a typed acceptance termination precondition failure', async () => {
    const unavailable = new RuntimeWorkerFaultInjectionUnavailableError('ownership unavailable')
    const { child, supervisor } = makeSupervisor(new FakeChild(), makeScope(), {
      onAcceptanceTerminationStarted: vi.fn().mockRejectedValue(unavailable),
    })
    await completeStartup(supervisor)
    await supervisor.activate()

    await expect(supervisor.terminateForAcceptance()).rejects.toBe(unavailable)
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('preserves a generic acceptance termination callback failure', async () => {
    const callbackError = new Error('session status publication failed')
    const { child, supervisor } = makeSupervisor(new FakeChild(), makeScope(), {
      onAcceptanceTerminationStarted: vi.fn().mockRejectedValue(callbackError),
    })
    await completeStartup(supervisor)
    await supervisor.activate()

    const error = await supervisor.terminateForAcceptance().catch((cause: unknown) => cause)

    expect(error).toBe(callbackError)
    expect(error).not.toBeInstanceOf(RuntimeWorkerFaultInjectionUnavailableError)
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('rejects acceptance termination when unexpected-exit reconciliation fails', async () => {
    const reconciliationError = new Error('durable dead terminal failed')
    const onUnexpectedExit = vi.fn().mockRejectedValue(reconciliationError)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const { child, scope, supervisor } = makeSupervisor(new FakeChild(), makeScope(), {
      onUnexpectedExit,
    })
    await completeStartup(supervisor)
    await supervisor.activate()

    await expect(supervisor.terminateForAcceptance()).rejects.toBe(reconciliationError)

    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(scope.close).toHaveBeenCalledOnce()
    expect(onUnexpectedExit).toHaveBeenCalledOnce()
    expect(consoleError).toHaveBeenCalledOnce()
    consoleError.mockRestore()
  })

  it('rejects acceptance termination when scope cleanup fails', async () => {
    const scopeCleanupError = new Error('writer lease cleanup failed')
    const onUnexpectedExit = vi.fn().mockResolvedValue(undefined)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const scope = makeScope({ close: vi.fn().mockRejectedValue(scopeCleanupError) })
    const { child, supervisor } = makeSupervisor(new FakeChild(), scope, { onUnexpectedExit })
    await completeStartup(supervisor)
    await supervisor.activate()

    await expect(supervisor.terminateForAcceptance()).rejects.toBe(scopeCleanupError)

    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
    expect(scope.close).toHaveBeenCalledOnce()
    expect(onUnexpectedExit).toHaveBeenCalledOnce()
    expect(consoleError).toHaveBeenCalledOnce()
    consoleError.mockRestore()
  })

  it('treats a child process error as an exit and cleans the scope', async () => {
    const { child, scope, supervisor } = makeSupervisor()
    const opening = supervisor.start()
    child.emit('error', new Error('worker gate EACCES'))
    await expect(opening).rejects.toThrow('worker gate EACCES')
    await supervisor.shutdown(async () => undefined).catch(() => undefined)
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })

  it('escalates to SIGTERM and SIGKILL when the Worker does not exit after close', async () => {
    vi.useFakeTimers()
    const child = new FakeChild()
    child.kill.mockImplementation((signal) => {
      if (signal === 'SIGKILL') queueMicrotask(() => child.emit('exit', null, 'SIGKILL'))
      return true
    })
    const { scope, supervisor } = makeSupervisor(child, makeScope(), {
      closeGraceMs: 10,
      signalGraceMs: 10,
    })
    await completeStartup(supervisor)
    const shutdown = supervisor.shutdown(async () => ({ committedThrough: 3 }))
    await vi.advanceTimersByTimeAsync(25)
    await shutdown
    expect(child.kill.mock.calls.map(([signal]) => signal)).toEqual(['SIGTERM', 'SIGKILL'])
    expect(scope.close).toHaveBeenCalledOnce()
    vi.useRealTimers()
  })

  it('rejects a gate child without a PID', async () => {
    const child = new FakeChild()
    child.pid = undefined as never
    const { scope, supervisor } = makeSupervisor(child)
    await expect(supervisor.start()).rejects.toThrow('without a PID')
    expect(scope.attachPid).not.toHaveBeenCalled()
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')
  })

  it('times out when the Worker never bootstraps and then cleans up on shutdown', async () => {
    const { child, scope, supervisor } = makeSupervisor(new FakeChild(), makeScope(), {
      bootstrapTimeoutMs: 30,
    })
    await expect(supervisor.start()).rejects.toThrow(
      'worker bootstrap timed out for session 335153',
    )
    await supervisor.shutdown(async () => undefined).catch(() => undefined)
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })

  it('times out when a bootstrapped Worker never reports startupResult', async () => {
    const { child, scope, supervisor } = makeSupervisor(new FakeChild(), makeScope(), {
      startupTimeoutMs: 30,
    })
    const startup = supervisor.start()
    await supervisor.attach(4312)
    await supervisor.bootstrap(43123)

    await expect(startup).rejects.toThrow('worker startup timed out for session 335153')
    await supervisor.shutdown(async () => undefined).catch(() => undefined)
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    expect(scope.kill).toHaveBeenCalledOnce()
    expect(scope.close).toHaveBeenCalledOnce()
  })
})
