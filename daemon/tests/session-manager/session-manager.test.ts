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
    const gate = deferred<{ close(): Promise<void>; status(): 'idle' | 'turn_running' }>()
    const prepare = vi.fn(() => gate.promise)
    const manager = new SessionManager({ prepare })

    const results = await Promise.all(
      Array.from({ length: 100 }, () =>
        manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' }),
      ),
    )
    expect(results).toEqual(
      Array.from({ length: 100 }, () => ({ status: 'accepted', last_status: 'preparing' })),
    )
    expect(prepare).toHaveBeenCalledOnce()
    expect(manager.status(['s1'])).toEqual({
      sessions: [{ session_id: 's1', runtime_present: false, last_status: 'preparing' }],
    })

    gate.resolve({ close: vi.fn(), status: () => 'idle' })
    await manager.waitForBackground('s1')
    expect(manager.status(['s1'])).toEqual({
      sessions: [{ session_id: 's1', runtime_present: true, last_status: 'idle' }],
    })
    await expect(
      manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' }),
    ).resolves.toEqual({ status: 'already_exists', last_status: 'idle' })
  })

  it('rejects a relationship mismatch without replacing the in-flight entry', async () => {
    const gate = deferred<{ close(): Promise<void>; status(): 'idle' | 'turn_running' }>()
    const manager = new SessionManager({ prepare: () => gate.promise })
    await manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
    await expect(
      manager.ensure({ session_id: 's1', task_id: 'other', agent_id: 'a1' }),
    ).rejects.toMatchObject({ code: 'SessionUnavailable' })
    expect(manager.status(['s1']).sessions[0]?.last_status).toBe('preparing')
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
    await manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
    const stopping = manager.stop({ session_id: 's1', reason: 'close' })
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
    await manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })

    await expect(manager.stop({ session_id: 's1', reason: 'close' })).resolves.toEqual({
      status: 'stopped',
    })
    await expect(manager.waitForBackground('s1')).resolves.toBeUndefined()
    expect(manager.status(['s1'])).toEqual({
      sessions: [
        {
          session_id: 's1',
          runtime_present: false,
          last_status: 'ended',
          ended_at: 123,
          ended_reason: 'stopped',
        },
      ],
    })
  })

  it('installs an irreversible stop gate before prepare resolves and closes the competing runtime', async () => {
    const gate = deferred<{ close(): Promise<void>; status(): 'idle' | 'turn_running' }>()
    const close = vi.fn(async () => undefined)
    const manager = new SessionManager({ prepare: () => gate.promise })
    await manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })

    const stopping = manager.stop({ session_id: 's1', reason: 'task_lifecycle' })
    gate.resolve({ close, status: () => 'idle' })
    await expect(stopping).resolves.toEqual({ status: 'stopped' })
    expect(close).toHaveBeenCalledOnce()
    expect(manager.status(['s1']).sessions[0]).toMatchObject({
      runtime_present: false,
      last_status: 'ended',
      ended_reason: 'stopped',
    })
    await expect(
      manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' }),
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
    await manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
    await manager.waitForBackground('s1')

    await expect(manager.stop({ session_id: 's1', reason: 'close' })).rejects.toThrow(
      'close failed',
    )
    expect(close).toHaveBeenCalledTimes(1)
    await expect(
      manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' }),
    ).rejects.toMatchObject({ code: 'SessionUnavailable' })
    expect(manager.status(['s1'])).toEqual({
      sessions: [{ session_id: 's1', runtime_present: true, last_status: 'idle' }],
    })

    await expect(manager.stop({ session_id: 's1', reason: 'close_retry' })).resolves.toEqual({
      status: 'stopped',
    })
    expect(close).toHaveBeenNthCalledWith(2, 'close_retry')
    expect(manager.status(['s1'])).toEqual({
      sessions: [
        {
          session_id: 's1',
          runtime_present: false,
          last_status: 'ended',
          ended_at: 123,
          ended_reason: 'stopped',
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
    await manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
    await manager.waitForBackground('s1')
    expect(manager.status(['s1']).sessions[0]?.last_status).toBe('failed')
    expect(() => manager.acknowledgeStatus('s1', 'ended')).toThrow('mismatch')
    expect(manager.status(['s1']).sessions[0]?.last_status).toBe('failed')
    manager.acknowledgeStatus('s1', 'failed')
    expect(manager.status(['s1']).sessions[0]?.last_status).toBe('not_running')
  })

  it('returns not_running for unknown IDs and an empty batch for explicit empty input', () => {
    const manager = new SessionManager({ prepare: vi.fn() })
    expect(manager.status([])).toEqual({ sessions: [] })
    expect(manager.status(['missing'])).toEqual({
      sessions: [{ session_id: 'missing', runtime_present: false, last_status: 'not_running' }],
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
    await manager.ensure({ session_id: 'observed', task_id: 't1', agent_id: 'a1' })
    await manager.waitForBackground('observed')
    manager.observeRuntimeTerminal('observed', 'RUNTIME_WORKER_EXITED', true)
    expect(manager.status(['observed']).sessions[0]).toEqual({
      session_id: 'observed',
      runtime_present: false,
      last_status: 'failed',
      ended_at: 456,
      ended_reason: 'runtime_failed',
    })
    expect(changes.at(-1)).toEqual(['observed', 'failed'])
    expect(onSessionClosing).toHaveBeenCalledOnce()
    expect(onSessionClosing).toHaveBeenCalledWith('observed')
    manager.acknowledgeStatus('observed', 'failed')
    expect(manager.status(['observed']).sessions[0]).toEqual({
      session_id: 'observed',
      runtime_present: false,
      last_status: 'not_running',
    })
  })

  it('closes the catch-up admission gate before failing an active Runtime', async () => {
    const onSessionClosing = vi.fn()
    const manager = new SessionManager({
      prepare: async () => ({ status: () => 'idle' as const, close: async () => undefined }),
      onSessionClosing,
      now: () => 456,
    })
    await manager.ensure({ session_id: 'failed', task_id: 't1', agent_id: 'a1' })
    await manager.waitForBackground('failed')

    await manager.failRuntime('failed')

    expect(onSessionClosing).toHaveBeenCalledOnce()
    expect(onSessionClosing).toHaveBeenCalledWith('failed')
    expect(manager.status(['failed']).sessions[0]).toMatchObject({
      runtime_present: false,
      last_status: 'failed',
      ended_reason: 'runtime_failed',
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
    await manager.ensure({ session_id: 'failed', task_id: 't1', agent_id: 'a1' })
    await manager.waitForBackground('failed')

    await expect(manager.failRuntime('failed')).rejects.toThrow('close transport failed')
    expect(manager.status(['failed']).sessions[0]).toEqual({
      session_id: 'failed',
      runtime_present: true,
      last_status: 'idle',
    })
    await expect(
      manager.ensure({ session_id: 'failed', task_id: 't1', agent_id: 'a1' }),
    ).rejects.toMatchObject({ code: 'SessionUnavailable' })

    await expect(manager.stop({ session_id: 'failed', reason: 'manual' })).resolves.toEqual({
      status: 'stopped',
    })
    expect(close).toHaveBeenNthCalledWith(2, 'manual')
    expect(manager.status(['failed']).sessions[0]).toMatchObject({
      runtime_present: false,
      last_status: 'failed',
      ended_reason: 'runtime_failed',
    })
    manager.acknowledgeStatus('failed', 'failed')
    expect(manager.status(['failed']).sessions[0].last_status).toBe('not_running')
  })

  it.each([
    'computer_deleted',
    'daemon_shutdown',
  ] as const)('preserves %s as the drain terminal reason', async (reason) => {
    const manager = new SessionManager({
      prepare: async () => ({ status: () => 'idle', close: async () => undefined }),
      now: () => 789,
    })
    await manager.ensure({ session_id: reason, task_id: 't1', agent_id: 'a1' })
    await manager.waitForBackground(reason)
    await manager.stop({ session_id: reason, reason })
    expect(manager.status([reason]).sessions[0]).toMatchObject({
      last_status: 'ended',
      ended_reason: reason,
    })
  })
})

describe('SessionManager event wake ownership', () => {
  it('wakes catch-up after prepare and coalesces explicit events-available through its callback', async () => {
    const wakeEvents = vi.fn()
    const manager = new SessionManager({
      prepare: async () => ({ status: () => 'idle', close: async () => undefined }),
      onEventsAvailable: wakeEvents,
    })
    await manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
    await manager.waitForBackground('s1')
    expect(wakeEvents).toHaveBeenCalledWith({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
    expect(manager.eventsAvailable('s1')).toEqual({ accepted: true })
    expect(wakeEvents).toHaveBeenCalledTimes(2)
  })
})
