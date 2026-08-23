import { describe, expect, it, vi } from 'vitest'
import type { ComputerConfigRead } from '../src/computer/config'
import { RegisterController, type RegisterSnapshot } from '../src/computer/register-controller'

const config: ComputerConfigRead = {
  valid: true,
  config: { computerId: 356799, serverUrl: 'https://server.test' },
}
const invalid: ComputerConfigRead = { valid: false, issues: ['bad config'] }
const tick = async () => {
  await new Promise<void>((resolve) => setImmediate(resolve))
}

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function harness(initial: ComputerConfigRead = config) {
  const sleeps: Array<{ ms: number; gate: ReturnType<typeof deferred<void>> }> = []
  const client = vi.fn()
  const stop = vi.fn(async () => [])
  const states: RegisterSnapshot[] = []
  const controller = new RegisterController({
    getConfig: () => initial,
    client,
    stopRuntimes: stop,
    sleep: (ms) => {
      const gate = deferred<void>()
      sleeps.push({ ms, gate })
      return gate.promise
    },
    now: () => 1000,
    random: () => 0,
    onState: (state) => states.push(state),
  })
  return {
    controller,
    client,
    stop,
    sleeps,
    states,
  }
}

describe('RegisterController', () => {
  it('makes zero network calls for invalid startup configuration', async () => {
    const h = harness(invalid)
    h.client.mockResolvedValue({
      kind: 'success',
      computerId: 356799,
      daemonUrl: 'http://127.0.0.1:9690',
    })
    h.controller.listenerReady(9690)
    await tick()
    expect(h.client).not.toHaveBeenCalled()
    expect(h.controller.snapshot().state).toBe('configuration_error')
  })

  it('retries transient errors with capped seeded jitter and resets after success', async () => {
    const h = harness()
    h.client
      .mockResolvedValueOnce({ kind: 'transient', message: 'timeout' })
      .mockResolvedValueOnce({
        kind: 'success',
        computerId: 356799,
        daemonUrl: 'http://127.0.0.1:9690',
      })
    h.controller.listenerReady(9690)
    await tick()
    expect(h.sleeps[0]?.ms).toBe(500)
    h.sleeps[0]?.gate.resolve()
    await tick()
    expect(h.controller.snapshot().state).toBe('registered')
  })

  it('blocks unknown 4xx at low frequency without changing identity', async () => {
    const h = harness()
    h.client.mockResolvedValueOnce({ kind: 'blocked', status: 418, message: 'teapot' })
    h.controller.listenerReady(9690)
    await tick()
    expect(h.controller.snapshot().state).toBe('blocked')
    expect(h.sleeps[0]?.ms).toBe(300_000)
    expect(h.client.mock.calls[0]?.[0].computerId).toBe(356799)
    expect(h.client.mock.calls[0]?.[1]).toBe(9690)
  })

  it('enters irreversible deleting and retries failed runtime drains before deleted', async () => {
    const h = harness()
    h.client.mockResolvedValue({ kind: 'deleted', code: 'ComputerDeleted', message: 'gone' })
    h.stop.mockResolvedValueOnce([{ id: 's1', message: 'close failed' }]).mockResolvedValueOnce([])
    h.controller.listenerReady(9690)
    await tick()
    expect(h.controller.snapshot()).toMatchObject({ state: 'deleting', runtime_stop_attempt: 1 })
    expect(h.sleeps[0]?.ms).toBe(30_000)
    expect(h.client).toHaveBeenCalledOnce()
    h.sleeps[0]?.gate.resolve()
    await tick()
    expect(h.controller.snapshot().state).toBe('deleted')
    expect(h.stop).toHaveBeenCalledTimes(2)
  })

  it('enters terminal superseded and drains runtimes once', async () => {
    const h = harness()
    h.client.mockResolvedValue({
      kind: 'superseded',
      code: 'DaemonInstanceSuperseded',
      message: 'another instance is current',
    })
    h.controller.listenerReady(9690)
    await tick()
    expect(h.controller.snapshot().state).toBe('superseded')
    expect(h.stop).toHaveBeenCalledOnce()
    expect(h.sleeps).toHaveLength(0)
  })
})

describe('RegisterController attempt invalidation', () => {
  it('waits for an in-flight deletion drain and finishes shutdown through the same lane', async () => {
    const h = harness()
    const drain = deferred<Array<{ id: string; message: string }>>()
    h.client.mockResolvedValue({ kind: 'deleted', code: 'ComputerDeleted', message: 'gone' })
    h.stop.mockImplementationOnce(() => drain.promise).mockResolvedValueOnce([])
    h.controller.listenerReady(9690)
    await tick()
    expect(h.controller.snapshot().state).toBe('deleting')
    const stopping = h.controller.stop()
    drain.resolve([{ id: 's1', message: 'failed' }])
    await stopping
    expect(h.stop).toHaveBeenCalledTimes(2)
    expect(h.controller.snapshot().state).toBe('stopped')
    const stoppedIndex = h.states.findIndex((state) => state.state === 'stopped')
    expect(h.states.slice(stoppedIndex + 1)).toHaveLength(0)
  })

  it('does not publish retry after stop aborts an in-flight request', async () => {
    const h = harness()
    let reject!: (error: Error) => void
    h.client.mockImplementation(
      (_config, _listenPort: number, signal: AbortSignal) =>
        new Promise((_resolve, r) => {
          reject = r
          signal.addEventListener('abort', () => reject(new Error('aborted')))
        }),
    )
    h.controller.listenerReady(9690)
    await tick()
    await h.controller.stop()
    await tick()
    expect(h.controller.snapshot().state).toBe('stopped')
    expect(h.sleeps).toHaveLength(0)
    expect(h.states.slice(h.states.findIndex((s) => s.state === 'stopped') + 1)).toHaveLength(0)
  })
})
