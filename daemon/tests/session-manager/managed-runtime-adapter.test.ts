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
  it('opens a worker from Server materialization and persists its runtime hint', async () => {
    const reg = registry()
    const worker = {
      handle: { runtimeSessionId: 'runtime-2' },
      messageStorePath: '/tmp/store',
      activate: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      warnings: [],
    }
    const setHint = vi.fn()
    const runtime = await openManagedRuntime({
      registry: reg as never,
      createWorker: vi.fn(async () => worker as never),
      createScope: vi.fn(async () => ({}) as never),
      unregisterScope: vi.fn(),
      setRuntimeSessionId: setHint,
      request: { session_id: 's1', task_id: 't1', agent_id: 'a1' },
      materialization: {
        context: {
          agent: { runtime_type: 'claude', provider_id: 'p1' },
          repo: { repo_type: 'git', subdirectory: null },
          memories: [],
          task: {},
          session: {},
        },
        credentials: [],
        provider: { provider_id: 'p1', env: {} },
      } as never,
      workdir: '/tmp/workdir',
      runtimeSessionId: 'runtime-1',
      signal: new AbortController().signal,
    })
    expect(reg.registerPlaceholder).toHaveBeenCalledWith('s1')
    expect(reg.attachTurnQueue).toHaveBeenCalledWith('s1', [])
    expect(setHint).toHaveBeenCalledWith('s1', 'runtime-2')
    expect(worker.activate).toHaveBeenCalledOnce()
    expect(worker.activate.mock.invocationCallOrder[0]).toBeLessThan(
      reg.openWorkerSession.mock.invocationCallOrder[0]!,
    )
    await runtime.close('stop')
    expect(reg.close).toHaveBeenCalledWith('s1', { closeCause: 'stop' })
  })

  it('does not persist a runtime hint when activation fails', async () => {
    const reg = registry()
    const setHint = vi.fn()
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
        setRuntimeSessionId: setHint,
        request: { session_id: 's1', task_id: 't1', agent_id: 'a1' },
        materialization: {
          context: {
            agent: {
              id: 'a1',
              display_name: 'Agent',
              description: '',
              runtime_type: 'claude',
              provider_id: 'p1',
            },
            repo: {
              id: 'r1',
              repo_type: 'git',
              git_url: 'git@example/repo.git',
              branch: 'main',
              description: null,
              subdirectory: null,
              local_path: null,
            },
            task: { id: 't1' },
            memories: [],
          },
          provider: { provider_id: 'p1', env: {} },
          credentials: [],
        } as never,
        workdir: '/tmp/workdir',
        runtimeSessionId: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('activate failed')
    expect(setHint).not.toHaveBeenCalled()
    expect(reg.openWorkerSession).not.toHaveBeenCalled()
    expect(worker.abort).toHaveBeenCalledOnce()
    expect(reg.discardOpeningSession).toHaveBeenCalledWith('s1')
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
        setRuntimeSessionId: vi.fn(),
        request: { session_id: 's1', task_id: 't1', agent_id: 'a1' },
        materialization: {
          context: {
            agent: {
              id: 'a1',
              display_name: 'Agent',
              description: '',
              runtime_type: 'claude',
              provider_id: 'p1',
            },
            repo: {
              id: 'r1',
              repo_type: 'git',
              git_url: 'git@example/repo.git',
              branch: 'main',
              description: null,
              subdirectory: null,
              local_path: null,
            },
            task: { id: 't1' },
            memories: [],
          },
          provider: { provider_id: 'p1', env: {} },
          credentials: [],
        } as never,
        workdir: '/tmp/workdir',
        runtimeSessionId: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('activate failed')
    expect(reg.get('s1')).toBeUndefined()
    expect(worker.abort).toHaveBeenCalledOnce()
  })

  it('removes a published real Registry entry when checkpoint hint persistence fails', async () => {
    const reg = new SessionRegistry({ idleTimeoutMs: 60_000 })
    const dir = mkdtempSync(join(tmpdir(), 'managed-adapter-'))
    dirs.push(dir)
    const storePath = join(dir, 'messages.sqlite')
    new SessionMessageWriter('s1', storePath).close()
    const unregisterScope = vi.fn()
    const worker = {
      handle: { runtimeSessionId: 'runtime-2' },
      messageStorePath: storePath,
      activate: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      warnings: [],
    }
    const checkpointError = new Error('checkpoint write failed')
    await expect(
      openManagedRuntime({
        registry: reg,
        createWorker: vi.fn(async () => worker as never),
        createScope: vi.fn(async () => ({}) as never),
        unregisterScope,
        setRuntimeSessionId: vi.fn(() => {
          throw checkpointError
        }),
        request: { session_id: 's1', task_id: 't1', agent_id: 'a1' },
        materialization: {
          context: {
            agent: {
              id: 'a1',
              display_name: 'Agent',
              description: '',
              runtime_type: 'claude',
              provider_id: 'p1',
            },
            repo: {
              id: 'r1',
              repo_type: 'git',
              git_url: 'git@example/repo.git',
              branch: 'main',
              description: null,
              subdirectory: null,
              local_path: null,
            },
            task: { id: 't1' },
            memories: [],
          },
          provider: { provider_id: 'p1', env: {} },
          credentials: [],
        } as never,
        workdir: '/tmp/workdir',
        runtimeSessionId: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toBe(checkpointError)
    expect(reg.get('s1')).toBeUndefined()
    expect(worker.abort).toHaveBeenCalledOnce()
    expect(unregisterScope).toHaveBeenCalledWith('s1')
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
        setRuntimeSessionId: vi.fn(),
        request: { session_id: 's1', task_id: 't1', agent_id: 'a1' },
        materialization: {
          context: {
            agent: {
              id: 'a1',
              display_name: 'Agent',
              description: '',
              runtime_type: 'claude',
              provider_id: 'p1',
            },
            repo: {
              id: 'r1',
              repo_type: 'git',
              git_url: 'git@example/repo.git',
              branch: 'main',
              description: null,
              subdirectory: null,
              local_path: null,
            },
            task: { id: 't1' },
            memories: [],
          },
          provider: { provider_id: 'p1', env: {} },
          credentials: [],
        } as never,
        workdir: '/tmp/workdir',
        runtimeSessionId: null,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('spawn failed')
    expect(reg.discardOpeningSession).toHaveBeenCalledWith('s1')
    expect(unregisterScope).toHaveBeenCalledWith('s1')
  })
})

it('converges a managed Worker close failure to failed after the Worker is already cleaned', async () => {
  const reg = new SessionRegistry({ idleTimeoutMs: 60_000 })
  const dir = mkdtempSync(join(tmpdir(), 'managed-close-failure-'))
  dirs.push(dir)
  const storePath = join(dir, 'messages.sqlite')
  new SessionMessageWriter('s1', storePath).close()
  const unregisterScope = vi.fn()
  const closeError = new Error('worker close request failed after cleanup')
  const worker = {
    handle: {
      runtimeSessionId: 'runtime-2',
      close: vi.fn(async () => {
        unregisterScope('s1')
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
        setRuntimeSessionId: vi.fn(),
        request,
        materialization: {
          context: {
            agent: {
              id: 'a1',
              display_name: 'Agent',
              description: '',
              runtime_type: 'claude',
              provider_id: 'p1',
            },
            repo: {
              id: 'r1',
              repo_type: 'git',
              git_url: 'git@example/repo.git',
              branch: 'main',
              description: null,
              subdirectory: null,
              local_path: null,
            },
            task: { id: 't1' },
            memories: [],
          },
          provider: { provider_id: 'p1', env: {} },
          credentials: [],
        } as never,
        workdir: dir,
        runtimeSessionId: null,
        signal,
        credentialRoot: join(dir, 'credentials'),
      }),
    now: () => 456,
    onStatusChanged: (sessionId, status) => changes.push([sessionId, status]),
  })

  await manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
  await manager.waitForBackground('s1')
  await expect(manager.failRuntime('s1')).resolves.toBeUndefined()

  expect(worker.handle.close).toHaveBeenCalledOnce()
  expect(unregisterScope).toHaveBeenCalledWith('s1')
  expect(reg.get('s1')).toBeUndefined()
  expect(manager.status(['s1']).sessions[0]).toMatchObject({
    runtime_present: false,
    last_status: 'failed',
    ended_reason: 'runtime_failed',
  })
  expect(changes.at(-1)).toEqual(['s1', 'failed'])
  await expect(
    manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' }),
  ).rejects.toMatchObject({ code: 'SessionUnavailable' })
  manager.acknowledgeStatus('s1', 'failed')
  expect(manager.status(['s1']).sessions[0].last_status).toBe('not_running')
})

it('exposes managed Worker shutdown failure to explicit stop callers', async () => {
  const reg = new SessionRegistry({ idleTimeoutMs: 60_000 })
  const dir = mkdtempSync(join(tmpdir(), 'managed-explicit-close-failure-'))
  dirs.push(dir)
  const storePath = join(dir, 'messages.sqlite')
  new SessionMessageWriter('s1', storePath).close()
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
    setRuntimeSessionId: vi.fn(),
    request: { session_id: 's1', task_id: 't1', agent_id: 'a1' },
    materialization: {
      context: {
        agent: {
          id: 'a1',
          display_name: 'Agent',
          description: '',
          runtime_type: 'claude',
          provider_id: 'p1',
        },
        repo: {
          id: 'r1',
          repo_type: 'git',
          git_url: 'git@example/repo.git',
          branch: 'main',
          description: null,
          subdirectory: null,
          local_path: null,
        },
        task: { id: 't1' },
        memories: [],
      },
      provider: { provider_id: 'p1', env: {} },
      credentials: [],
    } as never,
    workdir: dir,
    runtimeSessionId: null,
    signal: new AbortController().signal,
    credentialRoot: join(dir, 'credentials'),
  })

  await expect(runtime.close('stopped')).rejects.toBe(closeError)
  expect(reg.get('s1')).toBeUndefined()
})
