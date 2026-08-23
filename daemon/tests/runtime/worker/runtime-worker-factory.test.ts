import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const workerMocks = vi.hoisted(() => ({
  supervisorOptions: undefined as unknown,
  renderGuardWrappers: vi.fn(),
  register: vi.fn(),
  unregister: vi.fn(),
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
  RuntimeWorkerSupervisor: class {
    readonly controlSignal = new AbortController().signal
    constructor(options: unknown) {
      workerMocks.supervisorOptions = options
    }
    async start(): Promise<unknown> {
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

const dirs: string[] = []

afterEach(() => {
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
        startConfig: { sessionDir?: string }
      }
      expect(options.startConfig.sessionDir).toBe(
        join(dataDir, 'tasks', '1019', 'sessions', 'goose'),
      )
    } finally {
      if (previousDir === undefined) delete process.env.BEECODEAI_DIR
      else process.env.BEECODEAI_DIR = previousDir
    }
  })
})

describe('OpenCode daemon-owned artifact path', () => {
  it('passes one daemon-computed absolute config path to the Worker and cleans that same path', async () => {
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
          opencodeConfigDir?: string
          modelProviderId?: number
          serverUrl: string
          daemonUrl: string
          cliBinDir: string
        }
        onScopeCleanup(sessionId: number): void
      }
      const expectedConfigDir = join(dataDir, 'opencode-v2-configs', '586789')
      expect(options.startConfig.opencodeConfigDir).toBe(expectedConfigDir)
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

      mkdirSync(expectedConfigDir, { recursive: true })
      writeFileSync(join(expectedConfigDir, 'opencode.json'), '{}')
      await options.onScopeCleanup(586789)

      expect(existsSync(expectedConfigDir)).toBe(false)
    } finally {
      if (previousDir === undefined) delete process.env.BEECODEAI_DIR
      else process.env.BEECODEAI_DIR = previousDir
    }
  })
})
