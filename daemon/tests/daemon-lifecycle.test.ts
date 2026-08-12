import { describe, expect, it, vi } from 'vitest'
import { DaemonLifecycle, type DaemonLifecycleDependencies } from '../src/daemon'

function harness(overrides: Partial<DaemonLifecycleDependencies> = {}) {
  const calls: string[] = []
  const dependencies: DaemonLifecycleDependencies = {
    initializeDatabase: vi.fn(() => calls.push('db:start')),
    closeDatabase: vi.fn(() => calls.push('db:stop')),
    transport: {
      start: vi.fn(async () => {
        calls.push('transport:start')
        return { port: 19628 }
      }),
      startKeepalive: vi.fn(() => calls.push('keepalive:start')),
      stopKeepalive: vi.fn(() => calls.push('keepalive:stop')),
      stop: vi.fn(async () => calls.push('transport:stop')),
    },
    computerControl: {
      start: vi.fn(async () => calls.push('computer:start')),
      listenerReady: vi.fn((port) => calls.push(`computer:ready:${port}`)),
      stop: vi.fn(async () => calls.push('computer:stop')),
    },
    runtimeHost: {
      setDaemonBaseUrl: vi.fn((port) => calls.push(`runtime:url:${port}`)),
      prepareResources: vi.fn(async () => calls.push('runtime:prepare')),
      startMonitoring: vi.fn(() => calls.push('runtime:monitor:start')),
      stopMonitoring: vi.fn(() => calls.push('runtime:monitor:stop')),
    },
    legacyCenter: {
      restoreSessions: vi.fn(async () => calls.push('legacy:restore')),
      startSchedulers: vi.fn(() => calls.push('legacy:schedulers:start')),
      startCleaners: vi.fn(() => calls.push('legacy:cleaners:start')),
      stopSchedulers: vi.fn(() => calls.push('legacy:schedulers:stop')),
      stopCleaners: vi.fn(() => calls.push('legacy:cleaners:stop')),
    },
    ...overrides,
  }
  return { calls, dependencies }
}

describe('Daemon lifecycle', () => {
  it('preserves startup and shutdown order', async () => {
    const { calls, dependencies } = harness()
    const daemon = new DaemonLifecycle(dependencies)

    await daemon.start()
    await daemon.stop()

    expect(calls).toEqual([
      'db:start',
      'computer:start',
      'transport:start',
      'runtime:url:19628',
      'computer:ready:19628',
      'keepalive:start',
      'runtime:prepare',
      'legacy:restore',
      'legacy:schedulers:start',
      'legacy:cleaners:start',
      'runtime:monitor:start',
      'computer:stop',
      'keepalive:stop',
      'legacy:schedulers:stop',
      'legacy:cleaners:stop',
      'runtime:monitor:stop',
      'db:stop',
      'transport:stop',
    ])
  })

  it('allows a real shutdown after stop is called before start', async () => {
    const { calls, dependencies } = harness()
    const daemon = new DaemonLifecycle(dependencies)

    await daemon.stop()
    await daemon.start()
    await daemon.stop()

    expect(calls).toEqual([
      'db:start',
      'computer:start',
      'transport:start',
      'runtime:url:19628',
      'computer:ready:19628',
      'keepalive:start',
      'runtime:prepare',
      'legacy:restore',
      'legacy:schedulers:start',
      'legacy:cleaners:start',
      'runtime:monitor:start',
      'computer:stop',
      'keepalive:stop',
      'legacy:schedulers:stop',
      'legacy:cleaners:stop',
      'runtime:monitor:stop',
      'db:stop',
      'transport:stop',
    ])
  })

  it('shares one shutdown across concurrent and repeated stop calls', async () => {
    const { dependencies } = harness()
    const daemon = new DaemonLifecycle(dependencies)
    await daemon.start()

    await Promise.all([daemon.stop(), daemon.stop()])
    await daemon.stop()

    expect(dependencies.transport.stop).toHaveBeenCalledOnce()
    expect(dependencies.closeDatabase).toHaveBeenCalledOnce()
    expect(dependencies.legacyCenter.stopSchedulers).toHaveBeenCalledOnce()
  })

  it('closes database and attempted transport when listen fails', async () => {
    const listenError = new Error('listen failed')
    const { calls, dependencies } = harness()
    dependencies.transport.start = vi.fn(async () => {
      calls.push('transport:start')
      throw listenError
    })
    const daemon = new DaemonLifecycle(dependencies)

    await expect(daemon.start()).rejects.toBe(listenError)
    expect(calls).toEqual([
      'db:start',
      'computer:start',
      'transport:start',
      'computer:stop',
      'db:stop',
      'transport:stop',
    ])
  })

  it('releases acquired resources when startup fails after listen', async () => {
    const startError = new Error('restore failed')
    const { calls, dependencies } = harness()
    dependencies.legacyCenter.restoreSessions = vi.fn(async () => {
      calls.push('legacy:restore')
      throw startError
    })
    const daemon = new DaemonLifecycle(dependencies)

    await expect(daemon.start()).rejects.toBe(startError)
    expect(calls).toEqual([
      'db:start',
      'computer:start',
      'transport:start',
      'runtime:url:19628',
      'computer:ready:19628',
      'keepalive:start',
      'runtime:prepare',
      'legacy:restore',
      'computer:stop',
      'keepalive:stop',
      'db:stop',
      'transport:stop',
    ])
  })

  it('preserves startup and cleanup errors together', async () => {
    const startError = new Error('restore failed')
    const cleanupError = new Error('transport close failed')
    const { dependencies } = harness()
    dependencies.legacyCenter.restoreSessions = vi.fn(async () => {
      throw startError
    })
    dependencies.transport.stop = vi.fn(async () => {
      throw cleanupError
    })
    const daemon = new DaemonLifecycle(dependencies)

    await expect(daemon.start()).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AggregateError &&
        error.errors.includes(startError) &&
        error.errors.includes(cleanupError),
    )
  })
})
