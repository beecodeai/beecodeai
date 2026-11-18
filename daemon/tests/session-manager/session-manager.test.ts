import { beforeEach, describe, expect, it, vi } from 'vitest'

const recoveryMock = vi.hoisted(() => ({
  shouldRecoverResourceKill: vi.fn(),
}))

vi.mock('../../src/session/restart-continuation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/session/restart-continuation')>()
  return { ...actual, shouldRecoverResourceKill: recoveryMock.shouldRecoverResourceKill }
})

import { SessionManager } from '../../src/session-manager/session-manager'
import { RecoveryTargetEndedError } from '../../src/session-manager/session-prepare'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('SessionManager', () => {
  it('returns checkpoint identity independently of Runtime presence', () => {
    const storedCheckpoint = {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
      lastConsumedEventId: 12,
    }
    const manager = new SessionManager({
      prepare: vi.fn(() => new Promise(() => undefined)),
      resolveCheckpoint: (sessionId) => (sessionId === 335153 ? storedCheckpoint : undefined),
    })

    expect(manager.status([335153, 549306])).toEqual({
      sessions: [
        {
          sessionId: 335153,
          runtimePresent: false,
          lastStatus: 'not_running',
          checkpoint: {
            taskId: 1013,
            agentId: 603396,
            runtimeType: 'claude',
            runtimeSessionId: 'runtime-1',
            lastConsumedEventId: 12,
          },
        },
        {
          sessionId: 549306,
          runtimePresent: false,
          lastStatus: 'not_running',
          checkpoint: null,
        },
      ],
    })
  })
  it('returns accepted immediately and shares one prepare across concurrent ensure retries', async () => {
    const gate = deferred<{
      workdir: string
      close(): Promise<void>
      status(): 'idle' | 'turn_running'
    }>()
    const prepare = vi.fn(() => gate.promise)
    const manager = new SessionManager({ prepare })

    const results = await Promise.all(
      Array.from({ length: 100 }, () =>
        manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 }),
      ),
    )
    expect(results).toEqual(
      Array.from({ length: 100 }, () => ({
        status: 'accepted',
        lastStatus: 'preparing',
        disposition: 'started',
      })),
    )
    expect(prepare).toHaveBeenCalledOnce()
    expect(manager.status([335153])).toEqual({
      sessions: [
        { sessionId: 335153, runtimePresent: false, lastStatus: 'preparing', checkpoint: null },
      ],
    })

    gate.resolve({ workdir: '/tmp/exact runtime cwd', close: vi.fn(), status: () => 'idle' })
    await manager.waitForBackground(335153)
    expect(manager.status([335153])).toEqual({
      sessions: [
        {
          sessionId: 335153,
          runtimePresent: true,
          lastStatus: 'idle',
          workdir: '/tmp/exact runtime cwd',
          checkpoint: null,
        },
      ],
    })
    await expect(
      manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 }),
    ).resolves.toEqual({ status: 'already_exists', lastStatus: 'idle', disposition: 'started' })
  })

  it('does not answer already_exists while the Runtime is closing', async () => {
    let closing = false
    const manager = new SessionManager({
      prepare: async () => ({
        workdir: '/tmp/workdir',
        status: () => 'idle' as const,
        isClosing: () => closing,
        close: vi.fn(async () => undefined),
      }),
    })
    const request = { sessionId: 335153, taskId: 1013, agentId: 603396 }
    await manager.ensure(request)
    await manager.waitForBackground(335153)

    await expect(manager.ensure(request)).resolves.toMatchObject({ status: 'already_exists' })
    closing = true
    // 中断未收口后 Session 正在 close：此时到达的续跑消息不能投给即将结束的
    // Runtime，必须让调用方按退避重试，等结束后重新 ensure。
    await expect(manager.ensure(request)).rejects.toMatchObject({
      code: 'SessionUnavailable',
      message: '会话 335153 正在关闭',
    })
  })

  it('does not resolve a workdir until Session preparation has completed', async () => {
    const gate = deferred<{ close(): Promise<void>; status(): 'idle' | 'turn_running' }>()
    const resolveWorkdir = vi.fn(async () => '/tmp/prepared-workdir')
    const manager = new SessionManager({ prepare: () => gate.promise, resolveWorkdir })
    await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })

    const resolving = manager.workdir(335153)
    await Promise.resolve()
    expect(resolveWorkdir).not.toHaveBeenCalled()

    gate.resolve({ close: vi.fn(), status: () => 'idle' })
    await expect(resolving).resolves.toBe('/tmp/prepared-workdir')
    expect(resolveWorkdir).toHaveBeenCalledWith(335153, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
    })
  })

  it('lets stop abort preparation while workdir is waiting outside the operation lane', async () => {
    let prepareSignal: AbortSignal | undefined
    const resolveWorkdir = vi.fn(async () => '/tmp/missing-workdir')
    const manager = new SessionManager({
      prepare: (_request, signal) => {
        prepareSignal = signal
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('prepare aborted', 'AbortError')),
            { once: true },
          )
        })
      },
      resolveWorkdir,
    })
    await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })

    const resolving = manager.workdir(335153)
    const stopping = manager.stop({ sessionId: 335153, reason: 'task_lifecycle' })

    expect(prepareSignal?.aborted).toBe(true)
    await expect(stopping).resolves.toEqual({ status: 'stopped' })
    await expect(resolving).rejects.toMatchObject({ code: 'SessionUnavailable' })
    expect(resolveWorkdir).not.toHaveBeenCalled()
  })

  it('rejects workdir resolution without calling the resolver when preparation fails', async () => {
    const gate = deferred<{ close(): Promise<void>; status(): 'idle' | 'turn_running' }>()
    const resolveWorkdir = vi.fn(async () => '/tmp/missing-workdir')
    const manager = new SessionManager({ prepare: () => gate.promise, resolveWorkdir })
    await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })

    const resolving = manager.workdir(335153)
    gate.reject(new Error('clone failed'))

    await expect(resolving).rejects.toMatchObject({ code: 'SessionUnavailable' })
    expect(resolveWorkdir).not.toHaveBeenCalled()
  })

  it('reports a prepare failure to onPrepareFailed after entering the failed terminal state', async () => {
    const onPrepareFailed = vi.fn()
    const statuses: string[] = []
    const manager = new SessionManager({
      prepare: async () => {
        throw new Error('Invalid execution context (task.isPinned: Required)')
      },
      onPrepareFailed,
      onStatusChanged: (_sessionId, status) => statuses.push(status),
      now: () => 123,
    })
    await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await manager.waitForBackground(335153)

    expect(onPrepareFailed).toHaveBeenCalledOnce()
    const [request, error] = onPrepareFailed.mock.calls[0]!
    expect(request).toMatchObject({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    expect(String(error)).toContain('task.isPinned: Required')
    expect(manager.status([335153]).sessions[0]).toMatchObject({
      lastStatus: 'failed',
      endedReason: 'prepare_failed',
    })
    expect(statuses).toEqual(['preparing', 'failed'])
  })

  it('does not report onPrepareFailed when preparation is aborted by stop', async () => {
    const onPrepareFailed = vi.fn()
    const manager = new SessionManager({
      prepare: (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('prepare aborted', 'AbortError')),
            { once: true },
          )
        }),
      onPrepareFailed,
    })
    await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await manager.stop({ sessionId: 335153, reason: 'close' })
    await manager.waitForBackground(335153)

    expect(onPrepareFailed).not.toHaveBeenCalled()
  })

  it('rejects a relationship mismatch without replacing the in-flight entry', async () => {
    const gate = deferred<{ close(): Promise<void>; status(): 'idle' | 'turn_running' }>()
    const manager = new SessionManager({ prepare: () => gate.promise })
    await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await expect(
      manager.ensure({ sessionId: 335153, taskId: 1002, agentId: 603396 }),
    ).rejects.toMatchObject({ code: 'SessionUnavailable' })
    expect(manager.status([335153]).sessions[0]?.lastStatus).toBe('preparing')
  })

  it('aborts cancellable prepare work as soon as stop installs the gate', async () => {
    let signal: AbortSignal | undefined
    const gate = deferred<{ close(): Promise<void>; status(): 'idle' | 'turn_running' }>()
    const manager = new SessionManager({
      prepare: (_request, prepareSignal) => {
        signal = prepareSignal
        return gate.promise
      },
    })
    await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    const stopping = manager.stop({ sessionId: 335153, reason: 'close' })
    expect(signal?.aborted).toBe(true)
    gate.resolve({ close: vi.fn(), status: () => 'idle' })
    await stopping
  })

  it('converges stop when cancellable prepare rejects because the stop signal aborted it', async () => {
    const manager = new SessionManager({
      prepare: (_request, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('prepare aborted', 'AbortError')),
            { once: true },
          )
        }),
      now: () => 123,
    })
    await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })

    await expect(manager.stop({ sessionId: 335153, reason: 'close' })).resolves.toEqual({
      status: 'stopped',
    })
    await expect(manager.waitForBackground(335153)).resolves.toBeUndefined()
    expect(manager.status([335153])).toEqual({
      sessions: [
        {
          sessionId: 335153,
          runtimePresent: false,
          lastStatus: 'ended',
          endedAt: 123,
          endedReason: 'stopped',
          checkpoint: null,
        },
      ],
    })
  })

  it('installs an irreversible stop gate before prepare resolves and closes the competing runtime', async () => {
    const gate = deferred<{ close(): Promise<void>; status(): 'idle' | 'turn_running' }>()
    const close = vi.fn(async () => undefined)
    const manager = new SessionManager({ prepare: () => gate.promise })
    await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })

    const stopping = manager.stop({ sessionId: 335153, reason: 'task_lifecycle' })
    gate.resolve({ close, status: () => 'idle' })
    await expect(stopping).resolves.toEqual({ status: 'stopped' })
    expect(close).toHaveBeenCalledOnce()
    expect(manager.status([335153]).sessions[0]).toMatchObject({
      runtimePresent: false,
      lastStatus: 'ended',
      endedReason: 'stopped',
    })
    await expect(
      manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 }),
    ).rejects.toMatchObject({ code: 'SessionUnavailable' })
  })

  it('keeps the stopping gate and retries the same runtime after close fails', async () => {
    const close = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('close failed'))
      .mockResolvedValueOnce(undefined)
    const manager = new SessionManager({
      prepare: async () => ({ workdir: '/tmp/workdir', status: () => 'idle' as const, close }),
      now: () => 123,
    })
    await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await manager.waitForBackground(335153)

    await expect(manager.stop({ sessionId: 335153, reason: 'close' })).rejects.toThrow(
      'close failed',
    )
    expect(close).toHaveBeenCalledTimes(1)
    await expect(
      manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 }),
    ).rejects.toMatchObject({ code: 'SessionUnavailable' })
    expect(manager.status([335153])).toEqual({
      sessions: [
        {
          sessionId: 335153,
          runtimePresent: true,
          lastStatus: 'idle',
          workdir: '/tmp/workdir',
          checkpoint: null,
        },
      ],
    })

    await expect(manager.stop({ sessionId: 335153, reason: 'close_retry' })).resolves.toEqual({
      status: 'stopped',
    })
    expect(close).toHaveBeenNthCalledWith(2, 'close_retry')
    expect(manager.status([335153])).toEqual({
      sessions: [
        {
          sessionId: 335153,
          runtimePresent: false,
          lastStatus: 'ended',
          endedAt: 123,
          endedReason: 'stopped',
          checkpoint: null,
        },
      ],
    })
  })

  it('releases only the matching terminal observation after acknowledgement', async () => {
    const manager = new SessionManager({
      prepare: async () => {
        throw new Error('failed')
      },
    })
    await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await manager.waitForBackground(335153)
    expect(manager.status([335153]).sessions[0]?.lastStatus).toBe('failed')
    expect(() => manager.acknowledgeStatus(335153, 'ended')).toThrow('mismatch')
    expect(manager.status([335153]).sessions[0]?.lastStatus).toBe('failed')
    manager.acknowledgeStatus(335153, 'failed')
    expect(manager.status([335153]).sessions[0]?.lastStatus).toBe('not_running')
  })

  it('returns not_running for unknown IDs and an empty batch for explicit empty input', () => {
    const manager = new SessionManager({ prepare: vi.fn() })
    expect(manager.status([])).toEqual({ sessions: [] })
    expect(manager.status([549306])).toEqual({
      sessions: [
        { sessionId: 549306, runtimePresent: false, lastStatus: 'not_running', checkpoint: null },
      ],
    })
  })
})

describe('SessionManager runtime observations', () => {
  it('keeps a turn error as a live Runtime observation until the next turn', async () => {
    let status: 'idle' | 'turn_running' | 'turn_error' = 'idle'
    const close = vi.fn(async () => undefined)
    const changes: string[] = []
    const manager = new SessionManager({
      prepare: async () => ({ status: () => status, close }),
      onStatusChanged: (_sessionId, next) => changes.push(next),
    })
    await manager.ensure({ sessionId: 788087, taskId: 1013, agentId: 603396 })
    await manager.waitForBackground(788087)

    status = 'turn_error'
    manager.observeRuntimeStatus(788087, 'turn_error')

    expect(manager.status([788087]).sessions[0]).toMatchObject({
      runtimePresent: true,
      lastStatus: 'turn_error',
    })
    await expect(
      manager.ensure({ sessionId: 788087, taskId: 1013, agentId: 603396 }),
    ).resolves.toEqual({
      status: 'already_exists',
      lastStatus: 'turn_error',
      disposition: 'started',
    })
    expect(changes.at(-1)).toBe('turn_error')
    expect(close).not.toHaveBeenCalled()
  })

  it('retains an unexpected Runtime terminal until acknowledgement, then returns not_running', async () => {
    const changes: Array<[number, string]> = []
    const onSessionClosing = vi.fn()
    const manager = new SessionManager({
      prepare: async () => ({ status: () => 'idle', close: async () => undefined }),
      now: () => 456,
      onStatusChanged: (sessionId, status) => changes.push([sessionId, status]),
      onSessionClosing,
    })
    await manager.ensure({ sessionId: 788087, taskId: 1013, agentId: 603396 })
    await manager.waitForBackground(788087)
    manager.observeRuntimeTerminal(788087, 'RUNTIME_WORKER_EXITED', true)
    expect(manager.status([788087]).sessions[0]).toEqual({
      sessionId: 788087,
      runtimePresent: false,
      lastStatus: 'failed',
      endedAt: 456,
      endedReason: 'runtime_failed',
      checkpoint: null,
    })
    expect(changes.at(-1)).toEqual([788087, 'failed'])
    expect(onSessionClosing).toHaveBeenCalledOnce()
    expect(onSessionClosing).toHaveBeenCalledWith(788087)
    manager.acknowledgeStatus(788087, 'failed')
    expect(manager.status([788087]).sessions[0]).toEqual({
      sessionId: 788087,
      runtimePresent: false,
      lastStatus: 'not_running',
      checkpoint: null,
    })
  })

  it.each(['resource_killed', 'stalled'] as const)(
    'reports protected termination %s as recovering preparing',
    async (reason) => {
      const manager = new SessionManager({
        prepare: async () => ({ status: () => 'idle', close: async () => undefined }),
      })
      await manager.ensure({ sessionId: 990001, taskId: 1013, agentId: 603396 })
      await manager.waitForBackground(990001)
      manager.observeRuntimeTerminal(990001, reason)
      expect(manager.status([990001]).sessions[0]).toMatchObject({
        runtimePresent: false,
        lastStatus: 'preparing',
        endedReason: 'runtime_failed',
      })
    },
  )

  it('closes the catch-up admission gate before failing an active Runtime', async () => {
    const onSessionClosing = vi.fn()
    const manager = new SessionManager({
      prepare: async () => ({ status: () => 'idle' as const, close: async () => undefined }),
      onSessionClosing,
      now: () => 456,
    })
    await manager.ensure({ sessionId: 451480, taskId: 1013, agentId: 603396 })
    await manager.waitForBackground(451480)

    await manager.failRuntime(451480)

    expect(onSessionClosing).toHaveBeenCalledOnce()
    expect(onSessionClosing).toHaveBeenCalledWith(451480)
    expect(manager.status([451480]).sessions[0]).toMatchObject({
      runtimePresent: false,
      lastStatus: 'failed',
      endedReason: 'runtime_failed',
    })
  })

  it('retains failed terminal intent when Runtime close must be retried through stop', async () => {
    const close = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('close transport failed'))
      .mockResolvedValueOnce(undefined)
    const manager = new SessionManager({
      prepare: async () => ({ workdir: '/tmp/workdir', status: () => 'idle' as const, close }),
      now: () => 456,
    })
    await manager.ensure({ sessionId: 451480, taskId: 1013, agentId: 603396 })
    await manager.waitForBackground(451480)

    await expect(manager.failRuntime(451480)).rejects.toThrow('close transport failed')
    expect(manager.status([451480]).sessions[0]).toEqual({
      sessionId: 451480,
      runtimePresent: true,
      lastStatus: 'idle',
      workdir: '/tmp/workdir',
      checkpoint: null,
    })
    await expect(
      manager.ensure({ sessionId: 451480, taskId: 1013, agentId: 603396 }),
    ).rejects.toMatchObject({ code: 'SessionUnavailable' })

    await expect(manager.stop({ sessionId: 451480, reason: 'manual' })).resolves.toEqual({
      status: 'stopped',
    })
    expect(close).toHaveBeenNthCalledWith(2, 'manual')
    expect(manager.status([451480]).sessions[0]).toMatchObject({
      runtimePresent: false,
      lastStatus: 'failed',
      endedReason: 'runtime_failed',
    })
    manager.acknowledgeStatus(451480, 'failed')
    expect(manager.status([451480]).sessions[0].lastStatus).toBe('not_running')
  })

  it.each(['computer_deleted', 'daemon_shutdown'] as const)(
    'preserves %s as the drain terminal reason',
    async (reason) => {
      const manager = new SessionManager({
        prepare: async () => ({ status: () => 'idle', close: async () => undefined }),
        now: () => 789,
      })
      await manager.ensure({ sessionId: reason, taskId: 1013, agentId: 603396 })
      await manager.waitForBackground(reason)
      await manager.stop({ sessionId: reason, reason })
      expect(manager.status([reason]).sessions[0]).toMatchObject({
        lastStatus: 'ended',
        endedReason: reason,
      })
    },
  )
})

describe('SessionManager event wake ownership', () => {
  it('defers eventsAvailable while preparing until the Runtime queue exists', async () => {
    let finishPrepare!: (runtime: { status: () => 'idle'; close: () => Promise<void> }) => void
    const preparing = new Promise<{ status: () => 'idle'; close: () => Promise<void> }>(
      (resolve) => {
        finishPrepare = resolve
      },
    )
    const wakeEvents = vi.fn()
    const manager = new SessionManager({
      prepare: async () => preparing,
      onEventsAvailable: wakeEvents,
    })
    await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })

    expect(manager.eventsAvailable(335153)).toEqual({ status: 'accepted' })
    expect(manager.eventsAvailable(335153)).toEqual({ status: 'accepted' })
    expect(wakeEvents).not.toHaveBeenCalled()

    finishPrepare({ status: () => 'idle', close: async () => undefined })
    await manager.waitForBackground(335153)
    expect(wakeEvents).toHaveBeenCalledTimes(1)
    expect(wakeEvents).toHaveBeenCalledWith({ sessionId: 335153, taskId: 1013, agentId: 603396 })
  })

  it('wakes catch-up after prepare and coalesces explicit eventsAvailable through its callback', async () => {
    const wakeEvents = vi.fn()
    const manager = new SessionManager({
      prepare: async () => ({ status: () => 'idle', close: async () => undefined }),
      onEventsAvailable: wakeEvents,
    })
    await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await manager.waitForBackground(335153)
    expect(wakeEvents).toHaveBeenCalledWith({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    expect(manager.eventsAvailable(335153)).toEqual({ status: 'accepted' })
    expect(wakeEvents).toHaveBeenCalledTimes(2)
  })
})

describe('SessionManager resource kill recovery', () => {
  beforeEach(() => {
    recoveryMock.shouldRecoverResourceKill.mockReset()
  })

  async function managerWithTerminatedSession(
    prepare = vi.fn(async () => ({
      status: () => 'idle' as const,
      close: async () => undefined,
    })),
  ) {
    const manager = new SessionManager({ prepare })
    await manager.ensure({ sessionId: 990001, taskId: 1013, agentId: 603396 })
    await manager.waitForBackground(990001)
    manager.observeRuntimeTerminal(990001, 'resource_killed')
    return { manager, prepare }
  }

  it('restarts the same session with recovery intent when classification says recover', async () => {
    recoveryMock.shouldRecoverResourceKill.mockReturnValue(true)
    const { manager, prepare } = await managerWithTerminatedSession()
    await manager.restartAfterResourceKill({ sessionId: 990001, taskId: 1013, agentId: 603396 })
    await manager.waitForBackground(990001)
    expect(prepare).toHaveBeenCalledTimes(2)
    expect(prepare.mock.calls.at(-1)?.[0]).toMatchObject({
      sessionId: 990001,
      taskId: 1013,
      agentId: 603396,
      recovery: true,
    })
    expect(manager.status([990001]).sessions[0]?.lastStatus).toBe('idle')
  })

  it('converges failed when classification says not to recover', async () => {
    recoveryMock.shouldRecoverResourceKill.mockReturnValue(false)
    const { manager, prepare } = await managerWithTerminatedSession()
    await manager.restartAfterResourceKill({ sessionId: 990001, taskId: 1013, agentId: 603396 })
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(manager.status([990001]).sessions[0]).toMatchObject({
      runtimePresent: false,
      lastStatus: 'failed',
      endedReason: 'runtime_failed',
    })
    manager.acknowledgeStatus(990001, 'failed')
    expect(manager.status([990001]).sessions[0]?.lastStatus).toBe('not_running')
  })

  it('converges ended when a stop was requested before the restart', async () => {
    recoveryMock.shouldRecoverResourceKill.mockReturnValue(true)
    const { manager, prepare } = await managerWithTerminatedSession()
    await manager.stop({ sessionId: 990001, reason: 'close' })
    await manager.restartAfterResourceKill({ sessionId: 990001, taskId: 1013, agentId: 603396 })
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(manager.status([990001]).sessions[0]).toMatchObject({
      runtimePresent: false,
      lastStatus: 'ended',
      endedReason: 'stopped',
    })
  })

  it('converges failed when ensure throws', async () => {
    recoveryMock.shouldRecoverResourceKill.mockReturnValue(true)
    const { manager, prepare } = await managerWithTerminatedSession()
    manager.beginDrain()
    await manager.restartAfterResourceKill({ sessionId: 990001, taskId: 1013, agentId: 603396 })
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(manager.status([990001]).sessions[0]).toMatchObject({
      runtimePresent: false,
      lastStatus: 'failed',
      endedReason: 'runtime_failed',
    })
  })

  it('converges ended when the recovery prepare guard ends the target', async () => {
    recoveryMock.shouldRecoverResourceKill.mockReturnValue(true)
    const prepare = vi
      .fn()
      .mockResolvedValueOnce({ status: () => 'idle' as const, close: async () => undefined })
      .mockRejectedValueOnce(new RecoveryTargetEndedError('task closed'))
    const manager = new SessionManager({ prepare })
    await manager.ensure({ sessionId: 990001, taskId: 1013, agentId: 603396 })
    await manager.waitForBackground(990001)
    manager.observeRuntimeTerminal(990001, 'resource_killed')
    await manager.restartAfterResourceKill({ sessionId: 990001, taskId: 1013, agentId: 603396 })
    await manager.waitForBackground(990001)
    expect(prepare).toHaveBeenCalledTimes(2)
    expect(manager.status([990001]).sessions[0]).toMatchObject({
      runtimePresent: false,
      lastStatus: 'ended',
      endedReason: 'stopped',
    })
  })
})
