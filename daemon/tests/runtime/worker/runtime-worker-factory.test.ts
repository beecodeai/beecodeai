import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const workerMocks = vi.hoisted(() => ({
  supervisorOptions: undefined as unknown,
  startResult: undefined as undefined | (() => Promise<unknown>),
  renderGuardWrappers: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
}))

const processTreeMocks = vi.hoisted(() => ({
  spawnWorkerProcessTree: vi.fn(),
}))

vi.mock('../../../src/runtime/worker/process-tree.js', () => ({
  spawnWorkerProcessTree: processTreeMocks.spawnWorkerProcessTree,
}))

vi.mock('../../../src/services/real-bin.js', () => ({
  renderGuardWrappers: (...args: unknown[]) => workerMocks.renderGuardWrappers(...args),
}))

vi.mock('../../../src/services/login-shell', () => ({
  getAgentWorkdirLoginEnvironment: vi.fn(async () => ({
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  })),
}))

vi.mock('../../../src/runtime/worker/runtime-worker-registry.js', () => ({
  runtimeWorkerRegistry: {
    register: workerMocks.register,
    unregister: workerMocks.unregister,
  },
}))

vi.mock('../../../src/runtime/worker/runtime-worker-supervisor.js', () => ({
  RuntimeWorkerFaultInjectionUnavailableError: class extends Error {},
  RuntimeWorkerSupervisor: class {
    readonly controlSignal = new AbortController().signal
    constructor(options: unknown) {
      workerMocks.supervisorOptions = options
    }
    async start(): Promise<unknown> {
      if (workerMocks.startResult) return workerMocks.startResult()
      return {
        port: 4321,
        result: {
          status: 'started',
          sessionId: 586789,
          runtimeSessionId: 'runtime-opencode',
          warnings: [],
        },
      }
    }
    async activate(): Promise<void> {}
    async shutdown<T>(close: () => Promise<T>): Promise<T> {
      return close()
    }
    getCleanupOutcome(): undefined {
      return undefined
    }
  },
}))

import {
  cleanStaleLease,
  createRuntimeWorkerSession,
  resolveWorkerStartupTimeoutMs,
  setRuntimeWorkerDaemonBaseUrl,
} from '../../../src/runtime/worker/runtime-worker-factory'
import { RuntimeWorkerFaultInjectionUnavailableError } from '../../../src/runtime/worker/runtime-worker-supervisor'

const dirs: string[] = []

afterEach(() => {
  workerMocks.startResult = undefined
  for (const dir of dirs.splice(0)) {
    try {
      chmodSync(dir, 0o700)
    } catch {
      // 恢复可写以便清理
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('cleanStaleLease', () => {
  it('treats a missing lease as idempotent success (ENOENT ignored)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lease-'))
    dirs.push(dir)
    const storePath = join(dir, 's.sqlite')

    expect(() => cleanStaleLease(storePath, 335153)).not.toThrow()
  })

  it('removes an existing stale lease file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lease-'))
    dirs.push(dir)
    const storePath = join(dir, 's.sqlite')
    const leasePath = `${storePath}.writer-lease`
    writeFileSync(leasePath, '{"pid":99999}')

    cleanStaleLease(storePath, 335153)

    expect(existsSync(leasePath)).toBe(false)
  })

  it('throws on non-ENOENT unlink failure (does not silently swallow)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lease-'))
    dirs.push(dir)
    const storePath = join(dir, 's.sqlite')
    writeFileSync(`${storePath}.writer-lease`, '{"pid":99999}')
    // 目录去写权限 → unlink 抛 EACCES（非 ENOENT）
    chmodSync(dir, 0o500)

    try {
      expect(() => cleanStaleLease(storePath, 335153)).toThrow(/failed to clean stale writer-lease/)
    } finally {
      chmodSync(dir, 0o700)
    }
  })
})

describe('resolveWorkerStartupTimeoutMs', () => {
  it('allows the generic Runtime startup path to finish a 30s server readiness check', () => {
    expect(resolveWorkerStartupTimeoutMs(false)).toBe(45_000)
  })

  it('adds the full repository initialization budget before Runtime startup', () => {
    expect(resolveWorkerStartupTimeoutMs(true)).toBe(165_000)
  })
})

describe('acceptance termination precondition', () => {
  it('uses the closed unavailable error only when beginClose rejects the transition', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'worker-acceptance-termination-'))
    dirs.push(dataDir)
    const previousDir = process.env.BEECODEAI_DIR
    process.env.BEECODEAI_DIR = dataDir
    setRuntimeWorkerDaemonBaseUrl('http://127.0.0.1:3000')

    try {
      await createRuntimeWorkerSession({
        registry: {
          beginClose: vi.fn(() => false),
          failWorkerSession: vi.fn(),
          projectWorkerMessages: vi.fn(),
        } as never,
        scope: {
          sessionId: 586789,
          attachPid: vi.fn(),
          waitUntilEmpty: vi.fn(),
          kill: vi.fn(),
          close: vi.fn(),
        },
        serverUrl: 'https://server.example.test',
        sessionId: 586789,
        taskId: 1019,
        agentId: 529838,
        workdir: dataDir,
        context: undefined,
        providerEnv: {},
        runtimeSessionId: undefined,
        runtimeType: 'goose',
      })

      const options = workerMocks.supervisorOptions as {
        onAcceptanceTerminationStarted(): void
      }
      expect(() => options.onAcceptanceTerminationStarted()).toThrow(
        RuntimeWorkerFaultInjectionUnavailableError,
      )
    } finally {
      if (previousDir === undefined) delete process.env.BEECODEAI_DIR
      else process.env.BEECODEAI_DIR = previousDir
    }
  })
})

describe('Goose daemon-owned session path', () => {
  it('passes a task-persistent path root to the Worker', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'goose-worker-data-'))
    dirs.push(dataDir)
    const previousDir = process.env.BEECODEAI_DIR
    process.env.BEECODEAI_DIR = dataDir
    setRuntimeWorkerDaemonBaseUrl('http://127.0.0.1:3000')

    try {
      await createRuntimeWorkerSession({
        registry: {
          failWorkerSession: vi.fn(),
          projectWorkerMessages: vi.fn(),
        } as never,
        scope: {
          sessionId: 586789,
          attachPid: vi.fn(),
          waitUntilEmpty: vi.fn(),
          kill: vi.fn(),
          close: vi.fn(),
        },
        serverUrl: 'https://server.example.test',
        sessionId: 586789,
        taskId: 1019,
        agentId: 529838,
        workdir: dataDir,
        context: undefined,
        providerEnv: { OPENAI_API_KEY: 'key-a' },
        runtimeSessionId: undefined,
        runtimeType: 'goose',
      })

      const options = workerMocks.supervisorOptions as {
        startConfig: Record<string, unknown>
      }
      expect(options.startConfig).toMatchObject({
        runtimeType: 'goose',
        workdir: dataDir,
        messageStorePath: expect.stringContaining(String(586789)),
      })
      // A goose Worker must not carry another Runtime's private fields.
      for (const key of [
        'codexCatalogDir',
        'piAgentDir',
        'piSessionsRoot',
        'deepseekHarnessDir',
        'deepseekHarnessPatch',
        'runtimeExecutable',
        'runtimeNodeExecutable',
        'codebuddyIdentityEnv',
      ]) {
        expect(options.startConfig).not.toHaveProperty(key)
      }
    } finally {
      if (previousDir === undefined) delete process.env.BEECODEAI_DIR
      else process.env.BEECODEAI_DIR = previousDir
    }
  })
})

describe('OpenCode V1 Worker config', () => {
  it('passes the provider identity without creating a private V2 config artifact', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'opencode-worker-data-'))
    dirs.push(dataDir)
    const previousDir = process.env.BEECODEAI_DIR
    process.env.BEECODEAI_DIR = dataDir
    setRuntimeWorkerDaemonBaseUrl('http://127.0.0.1:3000')

    try {
      await createRuntimeWorkerSession({
        registry: {
          failWorkerSession: vi.fn(),
          projectWorkerMessages: vi.fn(),
        } as never,
        scope: {
          sessionId: 586789,
          attachPid: vi.fn(),
          waitUntilEmpty: vi.fn(),
          kill: vi.fn(),
          close: vi.fn(),
        },
        serverUrl: 'https://server.example.test',
        sessionId: 586789,
        taskId: 1019,
        agentId: 529838,
        workdir: dataDir,
        context: undefined,
        providerEnv: { OPENAI_API_KEY: 'key-a' },
        modelProviderId: 462068,
        runtimeSessionId: undefined,
        runtimeType: 'opencode',
      })

      const options = workerMocks.supervisorOptions as {
        startConfig: {
          modelProviderId?: number
          serverUrl: string
          daemonUrl: string
          cliBinDir: string
        }
        onScopeCleanup(sessionId: number): void
      }
      expect(options.startConfig).not.toHaveProperty('opencodeConfigDir')
      expect(options.startConfig.modelProviderId).toBe(462068)
      expect(options.startConfig.serverUrl).toBe('https://server.example.test')
      expect(options.startConfig.daemonUrl).toBe('http://127.0.0.1:3000')
      expect(options.startConfig.cliBinDir).toBe(dirname(process.execPath))
      expect(workerMocks.renderGuardWrappers).toHaveBeenCalledWith({
        wrappersDir: expect.any(String),
        cliContext: {
          executable: process.execPath,
          argsPrefix: expect.arrayContaining([expect.stringMatching(/cli\/index\.ts$/)]),
        },
      })
      await options.onScopeCleanup(586789)
    } finally {
      if (previousDir === undefined) delete process.env.BEECODEAI_DIR
      else process.env.BEECODEAI_DIR = previousDir
    }
  })
})

describe('Worker data root env', () => {
  it('passes the deployment data root and env into the Worker process', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'worker-datadir-'))
    dirs.push(dataDir)
    const previousDir = process.env.BEECODEAI_DIR
    const previousEnv = process.env.BEECODEAI_ENV
    process.env.BEECODEAI_DIR = dataDir
    process.env.BEECODEAI_ENV = 'v6-test'
    setRuntimeWorkerDaemonBaseUrl('http://127.0.0.1:3000')
    processTreeMocks.spawnWorkerProcessTree.mockReturnValue({})

    try {
      await createRuntimeWorkerSession({
        registry: {
          failWorkerSession: vi.fn(),
          projectWorkerMessages: vi.fn(),
        } as never,
        scope: {
          sessionId: 586789,
          attachPid: vi.fn(),
          waitUntilEmpty: vi.fn(),
          kill: vi.fn(),
          close: vi.fn(),
        },
        serverUrl: 'https://server.example.test',
        sessionId: 586789,
        taskId: 1019,
        agentId: 529838,
        workdir: dataDir,
        context: undefined,
        providerEnv: {},
        runtimeSessionId: undefined,
        runtimeType: 'goose',
      })

      const options = workerMocks.supervisorOptions as { spawn(): unknown }
      options.spawn()
      expect(processTreeMocks.spawnWorkerProcessTree).toHaveBeenCalledWith(
        process.execPath,
        expect.any(Array),
        expect.objectContaining({
          env: expect.objectContaining({
            BEECODEAI_ENV: 'v6-test',
            BEECODEAI_DIR: dataDir,
          }),
        }),
      )
    } finally {
      if (previousDir === undefined) delete process.env.BEECODEAI_DIR
      else process.env.BEECODEAI_DIR = previousDir
      if (previousEnv === undefined) delete process.env.BEECODEAI_ENV
      else process.env.BEECODEAI_ENV = previousEnv
    }
  })
})

describe('abortable Worker startup', () => {
  function controllableSignal() {
    const listeners = new Set<() => void>()
    const signal = {
      aborted: false,
      addEventListener: (_type: string, listener: () => void) => {
        listeners.add(listener)
      },
      removeEventListener: (_type: string, listener: () => void) => {
        listeners.delete(listener)
      },
    }
    return {
      signal: signal as unknown as AbortSignal,
      listenerCount: () => listeners.size,
    }
  }

  function baseOptions(workdir: string, signal?: AbortSignal) {
    return {
      registry: {
        failWorkerSession: vi.fn(),
        projectWorkerMessages: vi.fn(),
      } as never,
      scope: {
        sessionId: 586789,
        attachPid: vi.fn(),
        waitUntilEmpty: vi.fn(),
        kill: vi.fn(),
        close: vi.fn(),
      },
      serverUrl: 'https://server.example.test',
      sessionId: 586789,
      taskId: 1019,
      agentId: 529838,
      workdir,
      context: undefined,
      providerEnv: {},
      runtimeSessionId: undefined,
      runtimeType: 'goose' as const,
      signal,
    }
  }

  it('kills a slow Worker startup on abort instead of waiting out the startup timeout', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'worker-abort-'))
    dirs.push(dataDir)
    const previousDir = process.env.BEECODEAI_DIR
    process.env.BEECODEAI_DIR = dataDir
    setRuntimeWorkerDaemonBaseUrl('http://127.0.0.1:3000')
    workerMocks.unregister.mockClear()
    const abort = new AbortController()
    let startCalled = false
    workerMocks.startResult = () => {
      startCalled = true
      return new Promise(() => undefined)
    }

    try {
      const pending = createRuntimeWorkerSession(baseOptions(dataDir, abort.signal))
      await vi.waitFor(() => expect(startCalled).toBe(true))
      abort.abort()

      // 不等到 45s/165s：abort 立即让 startup 失败并终止 worker。
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(workerMocks.unregister).toHaveBeenCalled()
    } finally {
      if (previousDir === undefined) delete process.env.BEECODEAI_DIR
      else process.env.BEECODEAI_DIR = previousDir
    }
  })

  it('removes the abort listener once startup settles', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'worker-abort-cleanup-'))
    dirs.push(dataDir)
    const previousDir = process.env.BEECODEAI_DIR
    process.env.BEECODEAI_DIR = dataDir
    setRuntimeWorkerDaemonBaseUrl('http://127.0.0.1:3000')
    const { signal, listenerCount } = controllableSignal()

    try {
      await createRuntimeWorkerSession(baseOptions(dataDir, signal))
      expect(listenerCount()).toBe(0)
    } finally {
      if (previousDir === undefined) delete process.env.BEECODEAI_DIR
      else process.env.BEECODEAI_DIR = previousDir
    }
  })
})
