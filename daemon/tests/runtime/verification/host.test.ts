import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NoopResourceScope } from '../../../src/resources/noop-scope'
import {
  RuntimeVerificationFaultInjectionUnavailableError,
  RuntimeVerificationHost,
} from '../../../src/runtime/verification/host'
import { RuntimeWorkerFaultInjectionUnavailableError } from '../../../src/runtime/worker/runtime-worker-supervisor'
import { RuntimeWorkerResumeInvalidError } from '../../../src/runtime/worker/worker-protocol'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Runtime verification host', () => {
  it('allocates independent cases while keeping valid resume on the same task and workdir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-verification-host-'))
    roots.push(root)
    let nextId = 100
    let nextWorker = 1
    const opened: number[] = []
    const closed: number[] = []
    const scopeKills: Array<ReturnType<typeof vi.fn>> = []
    const workerFactory = vi.fn(
      async (options: { sessionId: number; agentId: number; runtimeSessionId?: string }) => ({
        handle: {
          runtimeSessionId: options.runtimeSessionId ?? `runtime-${options.sessionId}`,
          prompt: vi.fn(),
          interrupt: vi.fn(),
          close: vi.fn(),
          getContextUsage: vi.fn(),
          getCleanupOutcome: vi.fn(),
        } as never,
        workerInstanceId: `worker-${nextWorker++}`,
        messageStorePath: join(root, `${options.sessionId}.sqlite`),
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      }),
    )
    const host = new RuntimeVerificationHost({
      root,
      runtimeType: 'deepseekharness',
      providerConfig: {
        label: 'test',
        model: 'model',
        modelApi: 'anthropic.messages',
        env: { API_KEY: 'secret' },
      },
      allocateId: () => nextId++,
      registry: {
        registerOpening: (sessionId) => opened.push(sessionId),
        publishWorker: vi.fn(),
        close: async (sessionId) => {
          closed.push(sessionId)
        },
        discardOpening: vi.fn(),
        discardWorker: vi.fn(),
      },
      createScope: vi.fn(async (sessionId) => {
        const kill = vi.fn(async () => undefined)
        scopeKills.push(kill)
        return { sessionId, kill, waitUntilEmpty: vi.fn(async () => true) } as never
      }),
      workerFactory: workerFactory as never,
      unregisterScope: vi.fn(),
    })

    const firstCase = host.createCaseWorkspace('resume-contract', 1001)
    const secondCase = host.createCaseWorkspace('close-contract', 1002)
    const firstSession = await host.openSession(firstCase)
    const resumedSession = await host.restartSession(firstSession)

    expect(firstCase.taskId).not.toBe(secondCase.taskId)
    expect(existsSync(join(firstCase.workdir, '.git'))).toBe(true)
    expect(
      execFileSync('git', ['rev-list', '--count', 'HEAD'], {
        cwd: firstCase.workdir,
        encoding: 'utf8',
      }).trim(),
    ).toBe('1')
    expect(
      execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], {
        cwd: firstCase.workdir,
        encoding: 'utf8',
      }).trim(),
    ).toBe('.gitkeep')
    expect(firstCase.workdir).not.toBe(secondCase.workdir)
    expect(firstSession.agentId).toBe(103)
    expect(firstSession.num).toBe(1001)
    expect(firstSession.workerInstanceId).toBe('worker-1')
    expect(resumedSession.taskId).toBe(firstSession.taskId)
    expect(resumedSession.agentId).toBe(firstSession.agentId)
    expect(resumedSession.workdir).toBe(firstSession.workdir)
    expect(resumedSession.num).toBe(firstSession.num)
    expect(resumedSession.sessionId).toBe(firstSession.sessionId)
    expect(resumedSession.messageStorePath).toBe(firstSession.messageStorePath)
    expect(resumedSession.workerInstanceId).toBe('worker-2')
    expect(workerFactory.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        runtimeSessionId: firstSession.runtimeSessionId,
        sessionId: firstSession.sessionId,
        taskId: firstSession.taskId,
        agentId: firstSession.agentId,
        workdir: firstSession.workdir,
        modelApi: 'anthropic.messages',
      }),
    )
    expect(opened).toEqual([firstSession.sessionId, firstSession.sessionId])

    const firstWorker = await workerFactory.mock.results[0]!.value
    await expect(firstSession.forceKill()).rejects.toBeInstanceOf(
      RuntimeVerificationFaultInjectionUnavailableError,
    )
    await firstSession.abort()
    expect(scopeKills[0]).not.toHaveBeenCalled()
    expect(firstWorker.abort).not.toHaveBeenCalled()

    await resumedSession.close()
    expect(closed).toEqual([firstSession.sessionId])
  })

  it('kills the owned process scope for resume fault injection', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-verification-host-'))
    roots.push(root)
    const kill = vi.fn(async () => undefined)
    const waitUntilEmpty = vi.fn(async () => true)
    const closeRegistry = vi.fn(async () => undefined)
    const host = new RuntimeVerificationHost({
      root,
      runtimeType: 'pi',
      providerConfig: { label: 'test', model: 'model', env: {} },
      allocateId: (() => {
        let nextId = 200
        return () => nextId++
      })(),
      registry: {
        registerOpening: vi.fn(),
        publishWorker: vi.fn(),
        close: closeRegistry,
        discardOpening: vi.fn(),
        discardWorker: vi.fn(),
      },
      createScope: vi.fn(async (sessionId) => ({ sessionId, kill, waitUntilEmpty }) as never),
      workerFactory: vi.fn(async (options: { sessionId: number }) => ({
        handle: { runtimeSessionId: `runtime-${options.sessionId}` } as never,
        messageStorePath: join(root, `${options.sessionId}.sqlite`),
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      })) as never,
      unregisterScope: vi.fn(),
    })

    const session = await host.openSession(host.createCaseWorkspace('resume-contract', 1001))
    await session.forceKill()
    await host.dispose()

    expect(kill).toHaveBeenCalledOnce()
    expect(waitUntilEmpty).toHaveBeenCalledWith(10_000)
    expect(closeRegistry).toHaveBeenCalledWith(session.sessionId)
  })

  it('rejects fault injection immediately when the resource scope is degraded', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-verification-host-'))
    roots.push(root)
    const host = new RuntimeVerificationHost({
      root,
      runtimeType: 'pi',
      providerConfig: { label: 'test', model: 'model', env: {} },
      allocateId: (() => {
        let nextId = 225
        return () => nextId++
      })(),
      registry: {
        registerOpening: vi.fn(),
        publishWorker: vi.fn(),
        close: vi.fn(async () => undefined),
        discardOpening: vi.fn(),
        discardWorker: vi.fn(),
      },
      createScope: vi.fn(async (sessionId) => new NoopResourceScope(sessionId, 'not-delegated')),
      workerFactory: vi.fn(async (options: { sessionId: number }) => ({
        handle: { runtimeSessionId: `runtime-${options.sessionId}` } as never,
        messageStorePath: join(root, `${options.sessionId}.sqlite`),
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      })) as never,
      unregisterScope: vi.fn(),
    })

    const session = await host.openSession(host.createCaseWorkspace('resume-contract', 1001))

    await expect(session.forceKill()).rejects.toThrow(
      'Runtime fault injection unavailable: resource scope degraded (not-delegated)',
    )
    await host.dispose()
  })

  it('maps only a closed Worker precondition error to fault injection unavailable', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-verification-host-'))
    roots.push(root)
    const faultInjector = vi
      .fn()
      .mockRejectedValue(
        new RuntimeWorkerFaultInjectionUnavailableError('runtime worker ownership changed'),
      )
    const host = new RuntimeVerificationHost({
      root,
      runtimeType: 'pi',
      providerConfig: { label: 'test', model: 'model', env: {} },
      allocateId: () => 226,
      registry: {
        registerOpening: vi.fn(),
        publishWorker: vi.fn(),
        close: vi.fn(async () => undefined),
        discardOpening: vi.fn(),
        discardWorker: vi.fn(),
      },
      createScope: vi.fn(async (sessionId) => ({ sessionId }) as never),
      workerFactory: vi.fn(async (options: { sessionId: number }) => ({
        handle: { runtimeSessionId: `runtime-${options.sessionId}` } as never,
        workerInstanceId: 'worker-226',
        messageStorePath: join(root, `${options.sessionId}.sqlite`),
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      })) as never,
      unregisterScope: vi.fn(),
      faultInjector,
    })
    const session = await host.openSession(host.createCaseWorkspace('resume-contract', 1001))

    const error = await session.forceKill().catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(RuntimeVerificationFaultInjectionUnavailableError)
    expect((error as Error).cause).toBeInstanceOf(RuntimeWorkerFaultInjectionUnavailableError)
    await host.dispose()
  })

  it('keeps a failure after fault injection entered the control path as failed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-verification-host-'))
    roots.push(root)
    const executionError = new Error('reap failed after SIGKILL was delivered')
    const faultInjector = vi.fn().mockRejectedValue(executionError)
    const host = new RuntimeVerificationHost({
      root,
      runtimeType: 'pi',
      providerConfig: { label: 'test', model: 'model', env: {} },
      allocateId: () => 227,
      registry: {
        registerOpening: vi.fn(),
        publishWorker: vi.fn(),
        close: vi.fn(async () => undefined),
        discardOpening: vi.fn(),
        discardWorker: vi.fn(),
      },
      createScope: vi.fn(async (sessionId) => ({ sessionId }) as never),
      workerFactory: vi.fn(async (options: { sessionId: number }) => ({
        handle: { runtimeSessionId: `runtime-${options.sessionId}` } as never,
        workerInstanceId: 'worker-227',
        messageStorePath: join(root, `${options.sessionId}.sqlite`),
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      })) as never,
      unregisterScope: vi.fn(),
      faultInjector,
    })
    const session = await host.openSession(host.createCaseWorkspace('resume-contract', 1001))

    await expect(session.forceKill()).rejects.toBe(executionError)
    await host.dispose()
  })

  it('reports close failures during disposal and still disposes host resources', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-verification-host-'))
    roots.push(root)
    const disposeResources = vi.fn(async () => undefined)
    const host = new RuntimeVerificationHost({
      root,
      runtimeType: 'pi',
      providerConfig: { label: 'test', model: 'model', env: {} },
      allocateId: (() => {
        let nextId = 250
        return () => nextId++
      })(),
      registry: {
        registerOpening: vi.fn(),
        publishWorker: vi.fn(),
        close: vi.fn(async () => {
          throw new Error('registry close failed')
        }),
        discardOpening: vi.fn(),
        discardWorker: vi.fn(),
      },
      createScope: vi.fn(async (sessionId) => ({ sessionId }) as never),
      workerFactory: vi.fn(async (options: { sessionId: number }) => ({
        handle: { runtimeSessionId: `runtime-${options.sessionId}` } as never,
        messageStorePath: join(root, `${options.sessionId}.sqlite`),
        activate: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        warnings: [],
      })) as never,
      unregisterScope: vi.fn(),
      dispose: disposeResources,
    })
    await host.openSession(host.createCaseWorkspace('close-contract', 1001))

    await expect(host.dispose()).rejects.toThrow('registry close failed')
    expect(disposeResources).toHaveBeenCalledOnce()
  })

  it('removes the opening placeholder when scope creation fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-verification-host-'))
    roots.push(root)
    const discardOpening = vi.fn()
    const unregisterScope = vi.fn()
    const host = new RuntimeVerificationHost({
      root,
      runtimeType: 'pi',
      providerConfig: { label: 'test', model: 'model', env: {} },
      allocateId: (() => {
        let nextId = 300
        return () => nextId++
      })(),
      registry: {
        registerOpening: vi.fn(),
        publishWorker: vi.fn(),
        close: vi.fn(async () => undefined),
        discardOpening,
        discardWorker: vi.fn(),
      },
      createScope: vi.fn(async () => {
        throw new Error('scope failed')
      }),
      workerFactory: vi.fn() as never,
      unregisterScope,
    })

    await expect(
      host.openSession(host.createCaseWorkspace('open-first-turn', 1001)),
    ).rejects.toThrow('scope failed')
    expect(discardOpening).toHaveBeenCalledWith(301)
    expect(unregisterScope).toHaveBeenCalledWith(301)
  })

  it('returns exact cleanup evidence for an invalid resume open attempt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-verification-host-'))
    roots.push(root)
    const failure = new RuntimeWorkerResumeInvalidError('not_found', 'missing')
    const host = new RuntimeVerificationHost({
      root,
      runtimeType: 'pi',
      providerConfig: { label: 'test', model: 'model', env: {} },
      allocateId: (() => {
        let nextId = 400
        return () => nextId++
      })(),
      registry: {
        registerOpening: vi.fn(),
        publishWorker: vi.fn(),
        close: vi.fn(async () => undefined),
        discardOpening: vi.fn(),
        discardWorker: vi.fn(),
      },
      createScope: vi.fn(async (sessionId) => ({ sessionId, isAlive: async () => false }) as never),
      workerFactory: vi.fn(async () => {
        throw failure
      }),
      unregisterScope: vi.fn(),
      hasRegistrySession: () => false,
      hasWorkerOwnership: () => false,
      hasScope: () => false,
    })

    const attempt = await host.openSessionAttempt(
      host.createCaseWorkspace('resume-contract', 1001),
      'missing-runtime-session',
    )

    expect(attempt).toEqual({
      status: 'failed',
      sessionId: 401,
      error: failure,
      residue: {
        registryEntry: false,
        workerOwnership: false,
        registeredScope: false,
        scopeAlive: false,
        writerLease: false,
      },
    })
  })

  it('does not report a Noop resource scope as invalid-resume residue', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-verification-host-'))
    roots.push(root)
    const host = new RuntimeVerificationHost({
      root,
      runtimeType: 'goose',
      providerConfig: { label: 'test', model: 'model', env: {} },
      allocateId: (() => {
        let nextId = 500
        return () => nextId++
      })(),
      registry: {
        registerOpening: vi.fn(),
        publishWorker: vi.fn(),
        close: vi.fn(async () => undefined),
        discardOpening: vi.fn(),
        discardWorker: vi.fn(),
      },
      createScope: vi.fn(
        async (sessionId) => new NoopResourceScope(sessionId, 'controllers-unavailable'),
      ),
      workerFactory: vi.fn(async () => {
        throw new RuntimeWorkerResumeInvalidError('not_found', 'missing')
      }),
      unregisterScope: vi.fn(),
      hasRegistrySession: () => false,
      hasWorkerOwnership: () => false,
      hasScope: () => false,
    })

    const attempt = await host.openSessionAttempt(
      host.createCaseWorkspace('resume-contract', 1001),
      'missing-runtime-session',
    )

    expect(attempt.status).toBe('failed')
    if (attempt.status === 'failed') expect(attempt.residue.scopeAlive).toBe(false)
  })
})
