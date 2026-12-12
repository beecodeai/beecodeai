import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionMessageWriter } from '../../src/session/message-store/sqlite-store'
import { SessionRegistry } from '../../src/session/registry'
import { openManagedRuntime } from '../../src/session-manager/managed-runtime-adapter'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function registry() {
  return {
    registerPlaceholder: vi.fn(),
    attachTurnQueue: vi.fn(),
    openWorkerSession: vi.fn(),
    discardOpeningSession: vi.fn(),
    close: vi.fn(async () => undefined),
    get: vi.fn(() => ({ status: 'idle' })),
  }
}

describe('openManagedRuntime', () => {
  it('binds the full immutable checkpoint before event delivery starts', async () => {
    const reg = registry()
    const worker = {
      handle: { runtimeSessionId: 'runtime-2' },
      messageStorePath: '/tmp/store',
      activate: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      warnings: [],
    }
    const bindCheckpoint = vi.fn()
    const startEventDriver = vi.fn()
    const createWorker = vi.fn(async () => worker as never)
    const initialization = {
      cloneRoot: '/tmp/workdir',
      allowInitScript: true,
      dbCommand: 'echo init',
    }
    const runtime = await openManagedRuntime({
      registry: reg as never,
      createWorker,
      createScope: vi.fn(async () => ({}) as never),
      unregisterScope: vi.fn(),
      bindSessionCheckpoint: bindCheckpoint,
      startEventDriver,
      request: { sessionId: 335153, taskId: 1013, agentId: 603396 },
      materialization: {
        context: {
          agent: {
            id: 603396,
            name: 'Agent',
            description: '',
            runtimeType: 'claude',
            providerId: 462068,
          },
          repo: {
            id: 44,
            repoType: 'git',
            gitUrl: 'git@example/repo.git',
            branch: 'main',
            description: null,
            subdirectory: null,
            localPath: null,
          },
          agentMemory: `<memory_scope scope="agent">
  <memory id="3">
    personal &lt;rule&gt;
  </memory>
</memory_scope>
<memory_scope scope="team">
  <memory id="9">
    repo &amp; shared
  </memory>
</memory_scope>`,
          task: { id: 1013 },
          session: {},
        },
        credentials: [],
        provider: {
          providerId: 462068,
          apiKey: 'key',
          baseUrl: 'https://provider.test',
          modelId: null,
          modelApi: 'anthropic.messages',
          reasoningEffort: null,
        },
      } as never,
      workdir: '/tmp/workdir',
      initialization,
      runtimeSessionId: 'runtime-1',
      signal: new AbortController().signal,
    })
    expect(reg.registerPlaceholder).toHaveBeenCalledWith(335153, {
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
    })
    expect(reg.attachTurnQueue).toHaveBeenCalledWith(335153)
    expect(bindCheckpoint).toHaveBeenCalledWith({
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-2',
      sessionCreatedAt: null,
    })
    expect(bindCheckpoint.mock.invocationCallOrder[0]).toBeLessThan(
      startEventDriver.mock.invocationCallOrder[0]!,
    )
    expect(createWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        context: expect.objectContaining({
          agentMemory: `<memory_scope scope="agent">
  <memory id="3">
    personal &lt;rule&gt;
  </memory>
</memory_scope>
<memory_scope scope="team">
  <memory id="9">
    repo &amp; shared
  </memory>
</memory_scope>`,
        }),
      }),
    )
    expect(createWorker).toHaveBeenCalledWith(expect.objectContaining({ initialization }))
    expect(worker.activate).toHaveBeenCalledOnce()
    expect(worker.activate.mock.invocationCallOrder[0]).toBeLessThan(
      reg.openWorkerSession.mock.invocationCallOrder[0]!,
    )
    expect(runtime.workdir).toBe('/tmp/workdir')
    reg.get.mockReturnValue({ status: 'turn_error' })
    expect(runtime.status()).toBe('turn_error')
    reg.get.mockReturnValue({
      status: 'idle',
      session: {
        getContextUsage: vi.fn(async () => ({
          status: 'available',
          level: 'full',
          usage: { totalTokens: 2_000, maxTokens: 8_000, source: 'managed.context' },
        })),
      },
    } as never)
    await expect(runtime.getRuntimeInfo?.()).resolves.toMatchObject({
      runtime: 'claude',
      context: {
        status: 'available',
        value: { contextWindow: 8_000, tokensUsed: 2_000, tokensLeft: 6_000 },
        source: 'managed.context',
      },
    })
    await runtime.close('stop')
    expect(reg.close).toHaveBeenCalledWith(335153, { closeCause: 'stop' })
  })

  it('Pi + official DeepSeek baseUrl defaults to a 1M context window', async () => {
    const reg = registry()
    const worker = {
      handle: { runtimeSessionId: 'runtime-2' },
      messageStorePath: '/tmp/store',
      activate: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      warnings: [],
    }
    const createWorker = vi.fn(async () => worker as never)
    await openManagedRuntime({
      registry: reg as never,
      createWorker,
      createScope: vi.fn(async () => ({}) as never),
      unregisterScope: vi.fn(),
      bindSessionCheckpoint: vi.fn(),
      startEventDriver: vi.fn(),
      request: { sessionId: 335153, taskId: 1013, agentId: 603396 },
      materialization: {
        context: {
          agent: { id: 603396, name: 'Agent', description: '', runtimeType: 'pi', providerId: 1 },
          repo: {
            id: 44,
            repoType: 'git',
            gitUrl: 'git@example/repo.git',
            branch: 'main',
            description: null,
            subdirectory: null,
            localPath: null,
          },
          task: { id: 1013 },
          agentMemory: '',
          session: {},
        },
        credentials: [],
        provider: {
          providerId: 1,
          apiKey: 'key',
          baseUrl: 'https://api.deepseek.com',
          modelId: 'deepseek-flash',
          modelApi: 'openai.chat',
          reasoningEffort: null,
        },
      } as never,
      workdir: '/tmp/workdir',
      initialization: { cloneRoot: '/tmp/workdir', allowInitScript: true, dbCommand: 'echo init' },
      runtimeSessionId: 'runtime-1',
      signal: new AbortController().signal,
    })
    expect(createWorker).toHaveBeenCalledWith(expect.objectContaining({ contextWindow: 1_000_000 }))
  })

  it('does not persist a runtime hint when activation fails', async () => {
    const reg = registry()
    const bindCheckpoint = vi.fn()
    const worker = {
      handle: { runtimeSessionId: 'runtime-2' },
      messageStorePath: '/tmp/store',
      activate: vi.fn(async () => {
        throw new Error('activate failed')
      }),
      abort: vi.fn(async () => undefined),
      warnings: [],
    }
    await expect(
      openManagedRuntime({
        registry: reg as never,
        createWorker: vi.fn(async () => worker as never),
        createScope: vi.fn(async () => ({}) as never),
        unregisterScope: vi.fn(),
        bindSessionCheckpoint: bindCheckpoint,
        startEventDriver: vi.fn(),
        request: { sessionId: 335153, taskId: 1013, agentId: 603396 },
        materialization: {
          context: {
            agent: {
              id: 603396,
              displayName: 'Agent',
              description: '',
              runtimeType: 'claude',
              providerId: 462068,
            },
            repo: {
              id: 'r1',
              repoType: 'git',
              gitUrl: 'git@example/repo.git',
              branch: 'main',
              description: null,
              subdirectory: null,
              localPath: null,
            },
            task: { id: 1013 },
            agentMemory: '',
          },
          provider: {
            providerId: 462068,
            apiKey: 'key',
            baseUrl: 'https://provider.test',
            modelId: null,
            modelApi: 'anthropic.messages',
            reasoningEffort: null,
          },
          credentials: [],
        } as never,
        workdir: '/tmp/workdir',
        runtimeSessionId: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('activate failed')
    expect(bindCheckpoint).not.toHaveBeenCalled()
    expect(reg.openWorkerSession).not.toHaveBeenCalled()
    expect(worker.abort).toHaveBeenCalledOnce()
    expect(reg.discardOpeningSession).toHaveBeenCalledWith(335153)
  })

  it('removes a real Registry placeholder when activation rejects before publication', async () => {
    const reg = new SessionRegistry({ idleTimeoutMs: 60_000 })
    const worker = {
      handle: { runtimeSessionId: 'runtime-2' },
      messageStorePath: '/tmp/unused-store',
      activate: vi.fn(async () => {
        throw new Error('activate failed')
      }),
      abort: vi.fn(async () => undefined),
      warnings: [],
    }
    await expect(
      openManagedRuntime({
        registry: reg,
        createWorker: vi.fn(async () => worker as never),
        createScope: vi.fn(async () => ({}) as never),
        unregisterScope: vi.fn(),
        bindSessionCheckpoint: vi.fn(),
        startEventDriver: vi.fn(),
        request: { sessionId: 335153, taskId: 1013, agentId: 603396 },
        materialization: {
          context: {
            agent: {
              id: 603396,
              displayName: 'Agent',
              description: '',
              runtimeType: 'claude',
              providerId: 462068,
            },
            repo: {
              id: 'r1',
              repoType: 'git',
              gitUrl: 'git@example/repo.git',
              branch: 'main',
              description: null,
              subdirectory: null,
              localPath: null,
            },
            task: { id: 1013 },
            agentMemory: '',
          },
          provider: {
            providerId: 462068,
            apiKey: 'key',
            baseUrl: 'https://provider.test',
            modelId: null,
            modelApi: 'anthropic.messages',
            reasoningEffort: null,
          },
          credentials: [],
        } as never,
        workdir: '/tmp/workdir',
        runtimeSessionId: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('activate failed')
    expect(reg.get(335153)).toBeUndefined()
    expect(worker.abort).toHaveBeenCalledOnce()
  })

  it('removes a published real Registry entry when checkpoint hint persistence fails', async () => {
    const reg = new SessionRegistry({ idleTimeoutMs: 60_000 })
    const dir = mkdtempSync(join(tmpdir(), 'managed-adapter-'))
    dirs.push(dir)
    const storePath = join(dir, 'messages.sqlite')
    new SessionMessageWriter(335153, storePath).close()
    const unregisterScope = vi.fn()
    const worker = {
      handle: { runtimeSessionId: 'runtime-2' },
      messageStorePath: storePath,
      activate: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      warnings: [],
    }
    const checkpointError = new Error('checkpoint write failed')
    const startEventDriver = vi.fn()
    await expect(
      openManagedRuntime({
        registry: reg,
        createWorker: vi.fn(async () => worker as never),
        createScope: vi.fn(async () => ({}) as never),
        unregisterScope,
        bindSessionCheckpoint: vi.fn(() => {
          throw checkpointError
        }),
        startEventDriver,
        request: { sessionId: 335153, taskId: 1013, agentId: 603396 },
        materialization: {
          context: {
            agent: {
              id: 603396,
              displayName: 'Agent',
              description: '',
              runtimeType: 'claude',
              providerId: 462068,
            },
            repo: {
              id: 'r1',
              repoType: 'git',
              gitUrl: 'git@example/repo.git',
              branch: 'main',
              description: null,
              subdirectory: null,
              localPath: null,
            },
            task: { id: 1013 },
            agentMemory: '',
          },
          provider: {
            providerId: 462068,
            apiKey: 'key',
            baseUrl: 'https://provider.test',
            modelId: null,
            modelApi: 'anthropic.messages',
            reasoningEffort: null,
          },
          credentials: [],
        } as never,
        workdir: '/tmp/workdir',
        runtimeSessionId: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toBe(checkpointError)
    expect(reg.get(335153)).toBeUndefined()
    expect(worker.abort).toHaveBeenCalledOnce()
    expect(unregisterScope).toHaveBeenCalledWith(335153)
    expect(startEventDriver).not.toHaveBeenCalled()
  })

  it('aborts and discards the placeholder when worker setup fails', async () => {
    const reg = registry()
    const unregisterScope = vi.fn()
    await expect(
      openManagedRuntime({
        registry: reg as never,
        createWorker: vi.fn(async () => {
          throw new Error('spawn failed')
        }),
        createScope: vi.fn(async () => ({}) as never),
        unregisterScope,
        bindSessionCheckpoint: vi.fn(),
        startEventDriver: vi.fn(),
        request: { sessionId: 335153, taskId: 1013, agentId: 603396 },
        materialization: {
          context: {
            agent: {
              id: 603396,
              displayName: 'Agent',
              description: '',
              runtimeType: 'claude',
              providerId: 462068,
            },
            repo: {
              id: 'r1',
              repoType: 'git',
              gitUrl: 'git@example/repo.git',
              branch: 'main',
              description: null,
              subdirectory: null,
              localPath: null,
            },
            task: { id: 1013 },
            agentMemory: '',
          },
          provider: {
            providerId: 462068,
            apiKey: 'key',
            baseUrl: 'https://provider.test',
            modelId: null,
            modelApi: 'anthropic.messages',
            reasoningEffort: null,
          },
          credentials: [],
        } as never,
        workdir: '/tmp/workdir',
        runtimeSessionId: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('spawn failed')
    expect(reg.discardOpeningSession).toHaveBeenCalledWith(335153)
    expect(unregisterScope).toHaveBeenCalledWith(335153)
  })
})

it('converges a managed Worker close failure to failed after the Worker is already cleaned', async () => {
  const reg = new SessionRegistry({ idleTimeoutMs: 60_000 })
  const dir = mkdtempSync(join(tmpdir(), 'managed-close-failure-'))
  dirs.push(dir)
  const storePath = join(dir, 'messages.sqlite')
  new SessionMessageWriter(335153, storePath).close()
  const unregisterScope = vi.fn()
  const closeError = new Error('worker close request failed after cleanup')
  const worker = {
    handle: {
      runtimeSessionId: 'runtime-2',
      close: vi.fn(async () => {
        unregisterScope(335153)
        throw closeError
      }),
    },
    messageStorePath: storePath,
    activate: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
    warnings: [],
  }
  const changes: Array<[string, string]> = []
  const { SessionManager } = await import('../../src/session-manager/session-manager')
  const manager = new SessionManager({
    prepare: (request, signal) =>
      openManagedRuntime({
        registry: reg,
        createWorker: vi.fn(async () => worker as never),
        createScope: vi.fn(async () => ({}) as never),
        unregisterScope,
        bindSessionCheckpoint: vi.fn(),
        startEventDriver: vi.fn(),
        request,
        materialization: {
          context: {
            agent: {
              id: 603396,
              displayName: 'Agent',
              description: '',
              runtimeType: 'claude',
              providerId: 462068,
            },
            repo: {
              id: 'r1',
              repoType: 'git',
              gitUrl: 'git@example/repo.git',
              branch: 'main',
              description: null,
              subdirectory: null,
              localPath: null,
            },
            task: { id: 1013 },
            agentMemory: '',
          },
          provider: {
            providerId: 462068,
            apiKey: 'key',
            baseUrl: 'https://provider.test',
            modelId: null,
            modelApi: 'anthropic.messages',
            reasoningEffort: null,
          },
          credentials: [],
        } as never,
        workdir: dir,
        runtimeSessionId: null,
        signal,
      }),
    now: () => 456,
    onStatusChanged: (sessionId, status) => changes.push([sessionId, status]),
  })

  await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
  await manager.waitForBackground(335153)
  await expect(manager.failRuntime(335153)).resolves.toBeUndefined()

  expect(worker.handle.close).toHaveBeenCalledOnce()
  expect(unregisterScope).toHaveBeenCalledWith(335153)
  expect(reg.get(335153)).toBeUndefined()
  expect(manager.status([335153]).sessions[0]).toMatchObject({
    runtimePresent: false,
    lastStatus: 'failed',
    endedReason: 'runtime_failed',
  })
  expect(changes.at(-1)).toEqual([335153, 'failed'])
  await expect(
    manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 }),
  ).rejects.toMatchObject({ code: 'SessionUnavailable' })
  manager.acknowledgeStatus(335153, 'failed')
  expect(manager.status([335153]).sessions[0].lastStatus).toBe('not_running')
})

it('exposes managed Worker shutdown failure to explicit stop callers', async () => {
  const reg = new SessionRegistry({ idleTimeoutMs: 60_000 })
  const dir = mkdtempSync(join(tmpdir(), 'managed-explicit-close-failure-'))
  dirs.push(dir)
  const storePath = join(dir, 'messages.sqlite')
  new SessionMessageWriter(335153, storePath).close()
  const closeError = new Error('explicit worker close failed after cleanup')
  const worker = {
    handle: {
      runtimeSessionId: 'runtime-2',
      close: vi.fn().mockRejectedValue(closeError),
    },
    messageStorePath: storePath,
    activate: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
    warnings: [],
  }
  const runtime = await openManagedRuntime({
    registry: reg,
    createWorker: vi.fn(async () => worker as never),
    createScope: vi.fn(async () => ({}) as never),
    unregisterScope: vi.fn(),
    bindSessionCheckpoint: vi.fn(),
    startEventDriver: vi.fn(),
    request: { sessionId: 335153, taskId: 1013, agentId: 603396 },
    materialization: {
      context: {
        agent: {
          id: 603396,
          displayName: 'Agent',
          description: '',
          runtimeType: 'claude',
          providerId: 462068,
        },
        repo: {
          id: 'r1',
          repoType: 'git',
          gitUrl: 'git@example/repo.git',
          branch: 'main',
          description: null,
          subdirectory: null,
          localPath: null,
        },
        task: { id: 1013 },
        agentMemory: '',
      },
      provider: {
        providerId: 462068,
        apiKey: 'key',
        baseUrl: 'https://provider.test',
        modelId: null,
        modelApi: 'anthropic.messages',
        reasoningEffort: null,
      },
      credentials: [],
    } as never,
    workdir: dir,
    runtimeSessionId: null,
    signal: new AbortController().signal,
  })

  await expect(runtime.close('stopped')).rejects.toMatchObject({ cause: closeError })
  expect(reg.get(335153)).toBeUndefined()
})

it('composes supervisor shutdown failure through Registry and Manager terminal semantics', async () => {
  const { EventEmitter } = await import('node:events')
  const { RuntimeWorkerSupervisor } = await import(
    '../../src/runtime/worker/runtime-worker-supervisor'
  )
  const { WorkerRuntimeSessionHandle } = await import(
    '../../src/runtime/worker/worker-runtime-session-handle'
  )
  const { SessionManager } = await import('../../src/session-manager/session-manager')

  async function makeManagedGraph(sessionId: number) {
    class Child extends EventEmitter {
      pid = 4312
      kill = vi.fn(() => {
        queueMicrotask(() => this.emit('exit', null, 'SIGKILL'))
        return true
      })
    }
    const child = new Child()
    const unregisterScope = vi.fn()
    const scope = {
      sessionId,
      attachPid: vi.fn().mockResolvedValue(undefined),
      waitUntilEmpty: vi.fn().mockResolvedValue(false),
      kill: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    }
    const supervisor = new RuntimeWorkerSupervisor({
      scope,
      startConfig: {
        runtimeType: 'claude',
        sessionId,
        taskId: 1013,
        agentId: 603396,
        workdir: '/workdir',
        messageStorePath: `/sessions/${sessionId}.sqlite`,
      },
      spawn: () => child,
      closeGraceMs: 0,
      signalGraceMs: 0,
      reapTimeoutMs: 100,
      onScopeCleanup: unregisterScope,
    })
    const started = supervisor.start()
    await supervisor.attach(4312)
    await supervisor.bootstrap(43123)
    supervisor.reportStartupResult({
      status: 'started',
      sessionId,
      runtimeSessionId: `runtime-${sessionId}`,
    })
    await started
    await supervisor.activate()
    const closeError = new Error(`close request failed for ${sessionId}`)
    const handle = new WorkerRuntimeSessionHandle(
      `runtime-${sessionId}`,
      async (path) => {
        if (path !== '/api/worker/close') throw new Error(`unexpected control path ${path}`)
        return supervisor.shutdown(async () => {
          throw closeError
        })
      },
      () => supervisor.getCleanupOutcome(),
    )
    return { child, closeError, handle, scope, supervisor, unregisterScope }
  }

  const dir = mkdtempSync(join(tmpdir(), 'managed-supervisor-close-'))
  dirs.push(dir)
  const reg = new SessionRegistry({ idleTimeoutMs: 60_000 })
  const failed = await makeManagedGraph(451480)
  const stopped = await makeManagedGraph(515501)

  const manager = new SessionManager({
    prepare: async (request, signal) => {
      const graph = request.sessionId === 451480 ? failed : stopped
      const storePath = join(dir, `${request.sessionId}.sqlite`)
      new SessionMessageWriter(request.sessionId, storePath).close()
      return openManagedRuntime({
        registry: reg,
        createWorker: vi.fn(async () => ({
          handle: graph.handle,
          messageStorePath: storePath,
          activate: vi.fn(async () => undefined),
          abort: vi.fn(async () => undefined),
          warnings: [],
        })),
        createScope: vi.fn(async () => graph.scope as never),
        unregisterScope: graph.unregisterScope,
        bindSessionCheckpoint: vi.fn(),
        startEventDriver: vi.fn(),
        request,
        materialization: {
          context: {
            agent: {
              id: 603396,
              displayName: 'Agent',
              description: '',
              runtimeType: 'claude',
              providerId: 462068,
            },
            repo: {
              id: 'r1',
              repoType: 'git',
              gitUrl: 'git@example/repo.git',
              branch: 'main',
              description: null,
              subdirectory: null,
              localPath: null,
            },
            task: { id: 1013 },
            agentMemory: '',
          },
          provider: {
            providerId: 462068,
            apiKey: 'key',
            baseUrl: 'https://provider.test',
            modelId: null,
            modelApi: 'anthropic.messages',
            reasoningEffort: null,
          },
          credentials: [],
        } as never,
        workdir: dir,
        runtimeSessionId: null,
        signal,
      })
    },
    now: () => 456,
  })

  await manager.ensure({ sessionId: 451480, taskId: 1013, agentId: 603396 })
  await manager.waitForBackground(451480)
  await expect(manager.failRuntime(451480)).resolves.toBeUndefined()
  expect(failed.child.kill).toHaveBeenCalled()
  expect(failed.scope.kill).toHaveBeenCalledOnce()
  expect(failed.scope.close).toHaveBeenCalledOnce()
  expect(failed.unregisterScope).toHaveBeenCalledWith(451480)
  expect(reg.get(451480)).toBeUndefined()
  expect(manager.status([451480]).sessions[0]).toMatchObject({
    lastStatus: 'failed',
    endedReason: 'runtime_failed',
    runtimePresent: false,
  })
  manager.acknowledgeStatus(451480, 'failed')
  expect(manager.status([451480]).sessions[0].lastStatus).toBe('not_running')

  await manager.ensure({ sessionId: 515501, taskId: 1013, agentId: 603396 })
  await manager.waitForBackground(515501)
  await expect(manager.stop({ sessionId: 515501, reason: 'manual' })).rejects.toBe(
    stopped.closeError,
  )
  expect(stopped.scope.kill).toHaveBeenCalledOnce()
  expect(stopped.scope.close).toHaveBeenCalledOnce()
  expect(reg.get(515501)).toBeUndefined()
  expect(manager.status([515501]).sessions[0]).toMatchObject({
    runtimePresent: false,
    lastStatus: 'failed',
    endedReason: 'runtime_failed',
  })
  await expect(manager.stop({ sessionId: 515501, reason: 'retry' })).resolves.toEqual({
    status: 'already_stopped',
  })
  manager.acknowledgeStatus(515501, 'failed')
  expect(manager.status([515501]).sessions[0].lastStatus).toBe('not_running')
})

it('writes the resolved compaction percent for all supported runtimes and skips no-window ones', async () => {
  const run = async (
    sessionId: number,
    runtimeType: string,
    contextCompactionPercent: number | null,
  ) => {
    const entry: Record<string, unknown> = { status: 'idle' }
    const reg = registry()
    reg.get = vi.fn(() => entry)
    const worker = {
      handle: { runtimeSessionId: `runtime-${sessionId}` },
      messageStorePath: '/tmp/store',
      activate: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      warnings: [],
    }
    await openManagedRuntime({
      registry: reg as never,
      createWorker: vi.fn(async () => worker as never),
      createScope: vi.fn(async () => ({}) as never),
      unregisterScope: vi.fn(),
      bindSessionCheckpoint: vi.fn(),
      startEventDriver: vi.fn(),
      request: { sessionId, taskId: 1013, agentId: 603396 },
      materialization: {
        context: {
          agent: {
            id: 603396,
            name: 'Agent',
            description: '',
            runtimeType,
            providerId: null,
            contextCompactionPercent,
          },
          repo: {
            id: 1,
            repoType: 'git',
            gitUrl: 'git@example/repo.git',
            branch: 'main',
            description: null,
            subdirectory: null,
            localPath: null,
          },
          task: { id: 1013 },
          session: {},
          agentMemory: '',
        },
        provider: null,
        credentials: [],
      } as never,
      workdir: '/tmp/workdir',
      runtimeSessionId: null,
      signal: new AbortController().signal,
    })
    return entry
  }

  expect((await run(335201, 'deepseekharness', 50)).contextCompactionPercent).toBe(50)
  expect((await run(335202, 'claude', 80)).contextCompactionPercent).toBe(80)
  expect((await run(335203, 'goose', 80)).contextCompactionPercent).toBeUndefined()
  expect((await run(335204, 'kimicode', 80)).contextCompactionPercent).toBeUndefined()
})
