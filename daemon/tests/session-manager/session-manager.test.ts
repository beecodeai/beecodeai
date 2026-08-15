import { describe, expect, it, vi } from 'vitest'
import { SessionManager } from '../../src/session-manager/session-manager'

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
        manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' }),
      ),
    )
    expect(results).toEqual(
      Array.from({ length: 100 }, () => ({ status: 'accepted', lastStatus: 'preparing' })),
    )
    expect(prepare).toHaveBeenCalledOnce()
    expect(manager.status(['s1'])).toEqual({
      sessions: [{ sessionId: 's1', runtimePresent: false, lastStatus: 'preparing' }],
    })

    gate.resolve({ workdir: '/tmp/exact runtime cwd', close: vi.fn(), status: () => 'idle' })
    await manager.waitForBackground('s1')
    expect(manager.status(['s1'])).toEqual({
      sessions: [
        {
          sessionId: 's1',
          runtimePresent: true,
          lastStatus: 'idle',
          workdir: '/tmp/exact runtime cwd',
        },
      ],
    })
    await expect(manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })).resolves.toEqual(
      { status: 'already_exists', lastStatus: 'idle' },
    )
  })

  it('does not resolve a workdir until Session preparation has completed', async () => {
    const gate = deferred<{ close(): Promise<void>; status(): 'idle' | 'turn_running' }>()
    const resolveWorkdir = vi.fn(async () => '/tmp/prepared-workdir')
    const manager = new SessionManager({ prepare: () => gate.promise, resolveWorkdir })
    await manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })

    const resolving = manager.workdir('s1')
    await Promise.resolve()
    expect(resolveWorkdir).not.toHaveBeenCalled()

    gate.resolve({ close: vi.fn(), status: () => 'idle' })
    await expect(resolving).resolves.toBe('/tmp/prepared-workdir')
    expect(resolveWorkdir).toHaveBeenCalledWith('s1', {
      sessionId: 's1',
      taskId: 't1',
      agentId: 'a1',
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
    await manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })

    const resolving = manager.workdir('s1')
    const stopping = manager.stop({ sessionId: 's1', reason: 'task_lifecycle' })

    expect(prepareSignal?.aborted).toBe(true)
    await expect(stopping).resolves.toEqual({ status: 'stopped' })
    await expect(resolving).rejects.toMatchObject({ code: 'SessionUnavailable' })
    expect(resolveWorkdir).not.toHaveBeenCalled()
  })

  it('rejects workdir resolution without calling the resolver when preparation fails', async () => {
    const gate = deferred<{ close(): Promise<void>; status(): 'idle' | 'turn_running' }>()
    const resolveWorkdir = vi.fn(async () => '/tmp/missing-workdir')
    const manager = new SessionManager({ prepare: () => gate.promise, resolveWorkdir })
    await manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })

    const resolving = manager.workdir('s1')
    gate.reject(new Error('clone failed'))

    await expect(resolving).rejects.toMatchObject({ code: 'SessionUnavailable' })
    expect(resolveWorkdir).not.toHaveBeenCalled()
  })

  it('rejects a relationship mismatch without replacing the in-flight entry', async () => {
    const gate = deferred<{ close(): Promise<void>; status(): 'idle' | 'turn_running' }>()
    const manager = new SessionManager({ prepare: () => gate.promise })
    await manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
    await expect(
      manager.ensure({ sessionId: 's1', taskId: 'other', agentId: 'a1' }),
    ).rejects.toMatchObject({ code: 'SessionUnavailable' })
    expect(manager.status(['s1']).sessions[0]?.lastStatus).toBe('preparing')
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
    await manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
    const stopping = manager.stop({ sessionId: 's1', reason: 'close' })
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
    await manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })

    await expect(manager.stop({ sessionId: 's1', reason: 'close' })).resolves.toEqual({
      status: 'stopped',
    })
    await expect(manager.waitForBackground('s1')).resolves.toBeUndefined()
    expect(manager.status(['s1'])).toEqual({
      sessions: [
        {
          sessionId: 's1',
          runtimePresent: false,
          lastStatus: 'ended',
          endedAt: 123,
          endedReason: 'stopped',
        },
      ],
    })
  })

  it('installs an irreversible stop gate before prepare resolves and closes the competing runtime', async () => {
    const gate = deferred<{ close(): Promise<void>; status(): 'idle' | 'turn_running' }>()
    const close = vi.fn(async () => undefined)
    const manager = new SessionManager({ prepare: () => gate.promise })
    await manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })

    const stopping = manager.stop({ sessionId: 's1', reason: 'task_lifecycle' })
    gate.resolve({ close, status: () => 'idle' })
    await expect(stopping).resolves.toEqual({ status: 'stopped' })
    expect(close).toHaveBeenCalledOnce()
    expect(manager.status(['s1']).sessions[0]).toMatchObject({
      runtimePresent: false,
      lastStatus: 'ended',
      endedReason: 'stopped',
    })
    await expect(
      manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' }),
    ).rejects.toMatchObject({ code: 'SessionUnavailable' })
  })

  it('keeps the stopping gate and retries the same runtime after close fails', async () => {
    const close = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('close failed'))
      .mockResolvedValueOnce(undefined)
    const manager = new SessionManager({
      prepare: async () => ({ status: () => 'idle' as const, close }),
      now: () => 123,
    })
    await manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
    await manager.waitForBackground('s1')

    await expect(manager.stop({ sessionId: 's1', reason: 'close' })).rejects.toThrow('close failed')
    expect(close).toHaveBeenCalledTimes(1)
    await expect(
      manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' }),
    ).rejects.toMatchObject({ code: 'SessionUnavailable' })
    expect(manager.status(['s1'])).toEqual({
      sessions: [{ sessionId: 's1', runtimePresent: true, lastStatus: 'idle' }],
    })

    await expect(manager.stop({ sessionId: 's1', reason: 'close_retry' })).resolves.toEqual({
      status: 'stopped',
    })
    expect(close).toHaveBeenNthCalledWith(2, 'close_retry')
    expect(manager.status(['s1'])).toEqual({
      sessions: [
        {
          sessionId: 's1',
          runtimePresent: false,
          lastStatus: 'ended',
          endedAt: 123,
          endedReason: 'stopped',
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
    await manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
    await manager.waitForBackground('s1')
    expect(manager.status(['s1']).sessions[0]?.lastStatus).toBe('failed')
    expect(() => manager.acknowledgeStatus('s1', 'ended')).toThrow('mismatch')
    expect(manager.status(['s1']).sessions[0]?.lastStatus).toBe('failed')
    manager.acknowledgeStatus('s1', 'failed')
    expect(manager.status(['s1']).sessions[0]?.lastStatus).toBe('not_running')
  })

  it('returns not_running for unknown IDs and an empty batch for explicit empty input', () => {
    const manager = new SessionManager({ prepare: vi.fn() })
    expect(manager.status([])).toEqual({ sessions: [] })
    expect(manager.status(['missing'])).toEqual({
      sessions: [{ sessionId: 'missing', runtimePresent: false, lastStatus: 'not_running' }],
    })
  })
})

describe('SessionManager runtime observations', () => {
  it('retains an unexpected Runtime terminal until acknowledgement, then returns not_running', async () => {
    const changes: Array<[string, string]> = []
    const onSessionClosing = vi.fn()
    const manager = new SessionManager({
      prepare: async () => ({ status: () => 'idle', close: async () => undefined }),
      now: () => 456,
      onStatusChanged: (sessionId, status) => changes.push([sessionId, status]),
      onSessionClosing,
    })
    await manager.ensure({ sessionId: 'observed', taskId: 't1', agentId: 'a1' })
    await manager.waitForBackground('observed')
    manager.observeRuntimeTerminal('observed', 'RUNTIME_WORKER_EXITED', true)
    expect(manager.status(['observed']).sessions[0]).toEqual({
      sessionId: 'observed',
      runtimePresent: false,
      lastStatus: 'failed',
      endedAt: 456,
      endedReason: 'runtime_failed',
    })
    expect(changes.at(-1)).toEqual(['observed', 'failed'])
    expect(onSessionClosing).toHaveBeenCalledOnce()
    expect(onSessionClosing).toHaveBeenCalledWith('observed')
    manager.acknowledgeStatus('observed', 'failed')
    expect(manager.status(['observed']).sessions[0]).toEqual({
      sessionId: 'observed',
      runtimePresent: false,
      lastStatus: 'not_running',
    })
  })

  it('closes the catch-up admission gate before failing an active Runtime', async () => {
    const onSessionClosing = vi.fn()
    const manager = new SessionManager({
      prepare: async () => ({ status: () => 'idle' as const, close: async () => undefined }),
      onSessionClosing,
      now: () => 456,
    })
    await manager.ensure({ sessionId: 'failed', taskId: 't1', agentId: 'a1' })
    await manager.waitForBackground('failed')

    await manager.failRuntime('failed')

    expect(onSessionClosing).toHaveBeenCalledOnce()
    expect(onSessionClosing).toHaveBeenCalledWith('failed')
    expect(manager.status(['failed']).sessions[0]).toMatchObject({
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
      prepare: async () => ({ status: () => 'idle' as const, close }),
      now: () => 456,
    })
    await manager.ensure({ sessionId: 'failed', taskId: 't1', agentId: 'a1' })
    await manager.waitForBackground('failed')

    await expect(manager.failRuntime('failed')).rejects.toThrow('close transport failed')
    expect(manager.status(['failed']).sessions[0]).toEqual({
      sessionId: 'failed',
      runtimePresent: true,
      lastStatus: 'idle',
    })
    await expect(
      manager.ensure({ sessionId: 'failed', taskId: 't1', agentId: 'a1' }),
    ).rejects.toMatchObject({ code: 'SessionUnavailable' })

    await expect(manager.stop({ sessionId: 'failed', reason: 'manual' })).resolves.toEqual({
      status: 'stopped',
    })
    expect(close).toHaveBeenNthCalledWith(2, 'manual')
    expect(manager.status(['failed']).sessions[0]).toMatchObject({
      runtimePresent: false,
      lastStatus: 'failed',
      endedReason: 'runtime_failed',
    })
    manager.acknowledgeStatus('failed', 'failed')
    expect(manager.status(['failed']).sessions[0].lastStatus).toBe('not_running')
  })

  it.each(['computer_deleted', 'daemon_shutdown'] as const)(
    'preserves %s as the drain terminal reason',
    async (reason) => {
      const manager = new SessionManager({
        prepare: async () => ({ status: () => 'idle', close: async () => undefined }),
        now: () => 789,
      })
      await manager.ensure({ sessionId: reason, taskId: 't1', agentId: 'a1' })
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
    await manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })

    expect(manager.eventsAvailable('s1')).toEqual({ status: 'accepted' })
    expect(manager.eventsAvailable('s1')).toEqual({ status: 'accepted' })
    expect(wakeEvents).not.toHaveBeenCalled()

    finishPrepare({ status: () => 'idle', close: async () => undefined })
    await manager.waitForBackground('s1')
    expect(wakeEvents).toHaveBeenCalledTimes(1)
    expect(wakeEvents).toHaveBeenCalledWith({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
  })

  it('wakes catch-up after prepare and coalesces explicit eventsAvailable through its callback', async () => {
    const wakeEvents = vi.fn()
    const manager = new SessionManager({
      prepare: async () => ({ status: () => 'idle', close: async () => undefined }),
      onEventsAvailable: wakeEvents,
    })
    await manager.ensure({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
    await manager.waitForBackground('s1')
    expect(wakeEvents).toHaveBeenCalledWith({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
    expect(manager.eventsAvailable('s1')).toEqual({ status: 'accepted' })
    expect(wakeEvents).toHaveBeenCalledTimes(2)
  })
})
