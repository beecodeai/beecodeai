import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ComputerConfigRead } from '../src/computer/config'
import { ComputerControlPlane } from '../src/computer/control-plane'
import {
  type RegisterConnection,
  RegisterController,
  type RegisterResult,
  type RegisterSnapshot,
} from '../src/computer/register-controller'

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

/** ready 立即 settle 为 result、连接一直保持（closed 永不 settle）的假连接。 */
function connected(result: RegisterResult): RegisterConnection {
  return {
    ready: Promise.resolve(result),
    closed: new Promise<RegisterResult>(() => {}),
    close: vi.fn(),
  }
}

function harness(initial: ComputerConfigRead = config) {
  const sleeps: Array<{ ms: number; gate: ReturnType<typeof deferred<void>> }> = []
  const connect = vi.fn()
  const stop = vi.fn(async () => [])
  const states: RegisterSnapshot[] = []
  const controller = new RegisterController({
    getConfig: () => initial,
    connect,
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
  return { controller, connect, stop, sleeps, states }
}

describe('RegisterController', () => {
  it('makes zero network calls for invalid startup configuration', async () => {
    const h = harness(invalid)
    h.connect.mockResolvedValue(connected({ kind: 'success', computerId: 356799 }))
    h.controller.listenerReady(9690)
    await tick()
    expect(h.connect).not.toHaveBeenCalled()
    expect(h.controller.snapshot().state).toBe('configuration_error')
  })

  it('retries transient errors with capped seeded jitter and resets after success', async () => {
    const h = harness()
    h.connect
      .mockResolvedValueOnce(connected({ kind: 'transient', message: 'timeout' }))
      .mockResolvedValueOnce(connected({ kind: 'success', computerId: 356799 }))
    h.controller.listenerReady(9690)
    await tick()
    expect(h.sleeps[0]?.ms).toBe(500)
    h.sleeps[0]?.gate.resolve()
    await tick()
    expect(h.controller.snapshot().state).toBe('registered')
  })

  it('blocks unknown 4xx at low frequency without changing identity', async () => {
    const h = harness()
    h.connect.mockResolvedValueOnce(connected({ kind: 'blocked', status: 418, message: 'teapot' }))
    h.controller.listenerReady(9690)
    await tick()
    expect(h.controller.snapshot().state).toBe('blocked')
    expect(h.sleeps[0]?.ms).toBe(300_000)
    expect(h.connect.mock.calls[0]?.[0].computerId).toBe(356799)
    expect(h.connect.mock.calls[0]?.[1]).toBe(9690)
  })

  it('enters irreversible deleting and retries failed runtime drains before deleted', async () => {
    const h = harness()
    h.connect.mockResolvedValue(
      connected({ kind: 'deleted', code: 'ComputerDeleted', message: 'gone' }),
    )
    h.stop.mockResolvedValueOnce([{ id: 's1', message: 'close failed' }]).mockResolvedValueOnce([])
    h.controller.listenerReady(9690)
    await tick()
    expect(h.controller.snapshot()).toMatchObject({ state: 'deleting', runtime_stop_attempt: 1 })
    expect(h.sleeps[0]?.ms).toBe(30_000)
    expect(h.connect).toHaveBeenCalledOnce()
    h.sleeps[0]?.gate.resolve()
    await tick()
    expect(h.controller.snapshot().state).toBe('deleted')
    expect(h.stop).toHaveBeenCalledTimes(2)
  })

  it('enters terminal superseded and drains runtimes once', async () => {
    const h = harness()
    h.connect.mockResolvedValue(
      connected({
        kind: 'superseded',
        code: 'DaemonInstanceSuperseded',
        message: 'another instance is current',
      }),
    )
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
    h.connect.mockResolvedValue(
      connected({ kind: 'deleted', code: 'ComputerDeleted', message: 'gone' }),
    )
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

  it('does not publish retry after stop aborts an in-flight connection attempt', async () => {
    const h = harness()
    let reject!: (error: Error) => void
    h.connect.mockImplementation(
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

describe('ComputerControlPlane shutdown', () => {
  it('closes the tunnel only after the runtime drain has finished', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'control-plane-'))
    try {
      const configPath = join(dir, 'daemon-config.json')
      await writeFile(
        configPath,
        JSON.stringify({
          computerId: 1,
          serverUrl: 'https://server.test',
          computerToken: `1.${'A'.repeat(43)}`,
        }),
      )
      const drain = deferred<Array<{ id: number; message: string }>>()
      const close = vi.fn()
      const plane = new ComputerControlPlane({
        configPath,
        instanceId: 'instance-1',
        connect: async () => ({
          ready: Promise.resolve({ kind: 'success' as const, computerId: 1 }),
          closed: new Promise<RegisterResult>(() => {}),
          close,
        }),
        stopRuntimes: () => drain.promise,
      })
      await plane.start()
      plane.listenerReady(9690)
      await tick()
      // 生产路径由 connectTunnel 持有 activeConnection；测试注入 connect 不会设置它，
      // 这里直接挂一个假连接，验证 stop() 的关闭时机。
      ;(plane as unknown as { activeConnection: { close(): void } }).activeConnection = {
        close,
      }

      const stopping = plane.stop()
      await tick()
      expect(close).not.toHaveBeenCalled()

      drain.resolve([])
      await stopping
      expect(close).toHaveBeenCalledOnce()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
