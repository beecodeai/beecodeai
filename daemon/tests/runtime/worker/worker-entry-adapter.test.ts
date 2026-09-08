import { delimiter } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  ResolvedWorkerConfig,
  WorkerStartConfig,
} from '../../../src/runtime/worker/worker-protocol'
import { taskSessionWrappersDir } from '../../../src/services/task-paths'
import { encodeSessionContext } from '../../../src/session-context'

const {
  mockPi,
  mockKimi,
  mockDeepSeekHarness,
  mockOpenCode,
  mockMimo,
  mockGoose,
  mockQwen,
  mockCodeBuddy,
  mockClaude,
  mockCodex,
  mockRenderGuardWrappers,
  mockRunWorkerInitialization,
} = vi.hoisted(() => ({
  mockPi: vi.fn(),
  mockKimi: vi.fn(),
  mockDeepSeekHarness: vi.fn(),
  mockOpenCode: vi.fn(),
  mockMimo: vi.fn(),
  mockGoose: vi.fn(),
  mockQwen: vi.fn(),
  mockCodeBuddy: vi.fn(),
  mockClaude: vi.fn(),
  mockCodex: vi.fn(),
  mockRenderGuardWrappers: vi.fn(),
  mockRunWorkerInitialization: vi.fn(),
}))

vi.mock('../../../src/services/real-bin.js', () => ({
  renderGuardWrappers: (...args: unknown[]) => mockRenderGuardWrappers(...args),
}))

vi.mock('../../../src/services/worker-initialization.js', () => ({
  runWorkerInitialization: (...args: unknown[]) => mockRunWorkerInitialization(...args),
}))

vi.mock('../../../src/runtime/pi/worker-adapter.js', () => ({
  createPiWorkerSession: (...args: unknown[]) => mockPi(...args),
}))
vi.mock('../../../src/runtime/kimicode/worker-adapter.js', () => ({
  createKimiWorkerSession: (...args: unknown[]) => mockKimi(...args),
}))
vi.mock('../../../src/runtime/deepseekharness/worker-adapter.js', () => ({
  createDeepSeekHarnessWorkerSession: (...args: unknown[]) => mockDeepSeekHarness(...args),
}))
vi.mock('../../../src/runtime/opencode/worker-adapter.js', () => ({
  createOpenCodeWorkerSession: (...args: unknown[]) => mockOpenCode(...args),
}))
vi.mock('../../../src/runtime/mimo/worker-adapter.js', () => ({
  createMimoWorkerSession: (...args: unknown[]) => mockMimo(...args),
}))
vi.mock('../../../src/runtime/goose/worker-adapter.js', () => ({
  createGooseWorkerSession: (...args: unknown[]) => mockGoose(...args),
}))
vi.mock('../../../src/runtime/qwencode/worker-adapter.js', () => ({
  createQwenWorkerSession: (...args: unknown[]) => mockQwen(...args),
}))
vi.mock('../../../src/runtime/codebuddy/worker-adapter.js', () => ({
  createCodeBuddyWorkerSession: (...args: unknown[]) => mockCodeBuddy(...args),
}))
vi.mock('../../../src/runtime/claude/worker-adapter.js', () => ({
  createClaudeWorkerSession: (...args: unknown[]) => mockClaude(...args),
}))
vi.mock('../../../src/runtime/codex/worker-adapter.js', () => ({
  createCodexWorkerSession: (...args: unknown[]) => mockCodex(...args),
}))

import { loadWorkerSession } from '../../../src/runtime/worker/worker-entry-adapter'

const wrappersDir = taskSessionWrappersDir(1013, 335153)

const config: WorkerStartConfig = {
  runtimeType: 'opencode',
  sessionId: 335153,
  taskId: 1013,
  agentId: 603396,
  serverUrl: 'https://server.example.test',
  daemonUrl: 'http://127.0.0.1:9689',
  cliBinDir: '/version',
  workdir: '/work',
  messageStorePath: '/messages.sqlite',
  providerEnv: { OPENCODE_PROVIDER_ID: 'provider-a' },
  wrappersDir,
}

const originalProcessEnv = { ...process.env }

function expectedResolved(input: WorkerStartConfig): ResolvedWorkerConfig {
  return {
    ...input,
    runtimeEnv: {
      HOME: '/home/tester',
      PATH: [input.wrappersDir, '/user/bin', '/usr/bin'].join(delimiter),
      BASH_ENV: `${input.wrappersDir}/.beecodeai-bash-env`,
      BEECODEAI_PORT: '9689',
      BEECODEAI_ENV: 'v5',
      BEECODEAI_AGENT_ID: 'outer-agent',
      BEECODEAI_SESSION_CONTEXT: encodeSessionContext({
        serverUrl: input.serverUrl,
        daemonUrl: input.daemonUrl,
        sessionId: input.sessionId,
        agentId: input.agentId,
        taskId: input.taskId,
        computerToken: input.computerToken,
      }),
      HOST: '0.0.0.0',
      PORT: '9689',
      CUSTOM_LOGIN: 'yes',
    },
  }
}

describe('loadWorkerSession', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRunWorkerInitialization.mockResolvedValue(null)
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, {
      HOME: '/home/tester',
      PATH: '/user/bin:/usr/bin',
      BEECODEAI_PORT: '9689',
      BEECODEAI_ENV: 'v5',
      BEECODEAI_AGENT_ID: 'outer-agent',
      HOST: '0.0.0.0',
      PORT: '9689',
      CUSTOM_LOGIN: 'yes',
    })
  })

  afterAll(() => {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, originalProcessEnv)
  })

  it('rejects provider env that attempts to restore Worker control-plane variables', async () => {
    await expect(
      loadWorkerSession(
        {
          ...config,
          providerEnv: { ...config.providerEnv, BEECODEAI_ENV: 'v5' },
        },
        { daemonBaseUrl: 'http://127.0.0.1:9689' },
      ),
    ).rejects.toThrow('providerEnv contains reserved Worker environment key: BEECODEAI_ENV')
    expect(mockOpenCode).not.toHaveBeenCalled()
  })

  it('routes OpenCode exclusively to the V2 Worker adapter', async () => {
    const session = { runtimeSessionId: 'ses-opencode' }
    mockOpenCode.mockResolvedValue(session)

    await expect(
      loadWorkerSession(config, { daemonBaseUrl: 'http://127.0.0.1:9689' }),
    ).resolves.toEqual({ runtime: session, warnings: [] })
    expect(mockOpenCode).toHaveBeenCalledWith(expectedResolved(config))
    expect(mockRenderGuardWrappers).toHaveBeenCalledWith({
      wrappersDir,
      pathEnv: '/user/bin:/usr/bin',
      bashEnv: undefined,
    })
    expect(mockPi).not.toHaveBeenCalled()
    expect(mockKimi).not.toHaveBeenCalled()
    expect(mockMimo).not.toHaveBeenCalled()
  })

  it('routes MiMo exclusively to the V1 Worker adapter', async () => {
    const mimoConfig: WorkerStartConfig = { ...config, runtimeType: 'mimocode' }
    const session = { runtimeSessionId: 'ses-mimo' }
    mockMimo.mockResolvedValue(session)

    await expect(
      loadWorkerSession(mimoConfig, { daemonBaseUrl: 'http://127.0.0.1:9689' }),
    ).resolves.toEqual({ runtime: session, warnings: [] })
    expect(mockMimo).toHaveBeenCalledWith(expectedResolved(mimoConfig))
    expect(mockOpenCode).not.toHaveBeenCalled()
    expect(mockPi).not.toHaveBeenCalled()
    expect(mockKimi).not.toHaveBeenCalled()
  })

  it('routes Qwen exclusively to its Worker adapter', async () => {
    const qwenConfig: WorkerStartConfig = { ...config, runtimeType: 'qwencode' }
    const session = { runtimeSessionId: 'ses-qwen' }
    mockQwen.mockResolvedValue(session)

    await expect(
      loadWorkerSession(qwenConfig, { daemonBaseUrl: 'http://127.0.0.1:9689' }),
    ).resolves.toEqual({ runtime: session, warnings: [] })
    expect(mockQwen).toHaveBeenCalledWith(expectedResolved(qwenConfig))
    expect(mockOpenCode).not.toHaveBeenCalled()
    expect(mockMimo).not.toHaveBeenCalled()
    expect(mockPi).not.toHaveBeenCalled()
    expect(mockKimi).not.toHaveBeenCalled()
  })

  it('routes CodeBuddy exclusively to its Worker adapter', async () => {
    const codebuddyConfig = { ...config, runtimeType: 'codebuddy' } as WorkerStartConfig
    const session = { runtimeSessionId: 'codebuddy-native-id' }
    mockCodeBuddy.mockResolvedValue(session)

    await expect(
      loadWorkerSession(codebuddyConfig, { daemonBaseUrl: 'http://127.0.0.1:9689' }),
    ).resolves.toEqual({
      runtime: session,
      warnings: [],
    })
    expect(mockCodeBuddy).toHaveBeenCalledWith(expectedResolved(codebuddyConfig))
    expect(mockOpenCode).not.toHaveBeenCalled()
    expect(mockMimo).not.toHaveBeenCalled()
    expect(mockQwen).not.toHaveBeenCalled()
    expect(mockPi).not.toHaveBeenCalled()
    expect(mockKimi).not.toHaveBeenCalled()
  })

  it('routes Claude exclusively to its Worker adapter', async () => {
    const claudeConfig = { ...config, runtimeType: 'claude' } as WorkerStartConfig
    const session = { runtimeSessionId: 'claude-native-id' }
    mockClaude.mockResolvedValue(session)

    await expect(
      loadWorkerSession(claudeConfig, { daemonBaseUrl: 'http://127.0.0.1:9689' }),
    ).resolves.toEqual({
      runtime: session,
      warnings: [],
    })
    expect(mockClaude).toHaveBeenCalledWith(expectedResolved(claudeConfig))
    expect(mockOpenCode).not.toHaveBeenCalled()
    expect(mockMimo).not.toHaveBeenCalled()
    expect(mockQwen).not.toHaveBeenCalled()
    expect(mockCodeBuddy).not.toHaveBeenCalled()
    expect(mockPi).not.toHaveBeenCalled()
    expect(mockKimi).not.toHaveBeenCalled()
  })

  it('routes Codex exclusively to its Worker adapter', async () => {
    const codexConfig = {
      ...config,
      runtimeType: 'codex',
      modelProviderId: 'provider-codex',
    } as WorkerStartConfig
    const session = { runtimeSessionId: 'codex-thread-id' }
    mockCodex.mockResolvedValue(session)

    await expect(
      loadWorkerSession(codexConfig, { daemonBaseUrl: 'http://127.0.0.1:9689' }),
    ).resolves.toEqual({
      runtime: session,
      warnings: [],
    })
    expect(mockCodex).toHaveBeenCalledWith(expectedResolved(codexConfig))
    expect(mockClaude).not.toHaveBeenCalled()
    expect(mockOpenCode).not.toHaveBeenCalled()
    expect(mockMimo).not.toHaveBeenCalled()
    expect(mockQwen).not.toHaveBeenCalled()
    expect(mockCodeBuddy).not.toHaveBeenCalled()
    expect(mockPi).not.toHaveBeenCalled()
    expect(mockKimi).not.toHaveBeenCalled()
  })

  it('routes Goose exclusively to its Worker adapter', async () => {
    const gooseConfig = { ...config, runtimeType: 'goose' } as WorkerStartConfig
    const session = { runtimeSessionId: 'goose-session-id' }
    mockGoose.mockResolvedValue(session)

    await expect(
      loadWorkerSession(gooseConfig, { daemonBaseUrl: 'http://127.0.0.1:9689' }),
    ).resolves.toEqual({
      runtime: session,
      warnings: [],
    })
    expect(mockGoose).toHaveBeenCalledWith(expectedResolved(gooseConfig))
    expect(mockOpenCode).not.toHaveBeenCalled()
  })

  it('routes DeepSeek Harness exclusively to its Worker adapter', async () => {
    const deepSeekConfig = {
      ...config,
      runtimeType: 'deepseekharness',
      modelApi: 'openai.chat',
      deepseekHarnessDir: '/private/dsh',
      deepseekHarnessPatch: '/private/dsh/launch.yml',
    } as WorkerStartConfig
    const session = { runtimeSessionId: 'dsh-session-id' }
    mockDeepSeekHarness.mockResolvedValue(session)

    await expect(
      loadWorkerSession(deepSeekConfig, { daemonBaseUrl: 'http://127.0.0.1:9689' }),
    ).resolves.toEqual({ runtime: session, warnings: [] })
    expect(mockDeepSeekHarness).toHaveBeenCalledWith(expectedResolved(deepSeekConfig))
    expect(mockGoose).not.toHaveBeenCalled()
    expect(mockOpenCode).not.toHaveBeenCalled()
  })

  it('preserves the finalized login environment before loading Kimi', async () => {
    const kimiConfig = {
      ...config,
      runtimeType: 'kimicode',
      providerEnv: { KIMI_API_KEY: 'kimi-key' },
    } as WorkerStartConfig
    const session = { runtimeSessionId: 'kimi-session-id' }
    mockKimi.mockResolvedValue(session)

    await expect(
      loadWorkerSession(kimiConfig, { daemonBaseUrl: 'http://127.0.0.1:9689' }),
    ).resolves.toEqual({ runtime: session, warnings: [] })
    expect(mockKimi).toHaveBeenCalledWith(expectedResolved(kimiConfig))
    expect(process.env.PATH).toBe(expectedResolved(kimiConfig).runtimeEnv.PATH)
    expect(process.env.CUSTOM_LOGIN).toBe('yes')
    expect(process.env.BEECODEAI_ENV).toBe('v5')
    expect(process.env.HOST).toBe('0.0.0.0')
    expect(process.env.PORT).toBe('9689')
  })

  it('runs first-start initialization before loading the Runtime and returns nonfatal warnings', async () => {
    const initialization = {
      cloneRoot: '/clone',
      allowInitScript: true,
      dbCommand: 'prepare-project',
    }
    const initializedConfig: WorkerStartConfig = { ...config, initialization }
    const session = { runtimeSessionId: 'ses-opencode' }
    mockRunWorkerInitialization.mockResolvedValue('init failed but Runtime may continue')
    mockOpenCode.mockResolvedValue(session)

    await expect(
      loadWorkerSession(initializedConfig, { daemonBaseUrl: 'http://127.0.0.1:9689' }),
    ).resolves.toEqual({
      runtime: session,
      warnings: ['init failed but Runtime may continue'],
    })
    expect(mockRunWorkerInitialization).toHaveBeenCalledWith(initialization)
    expect(mockRunWorkerInitialization.mock.invocationCallOrder[0]).toBeLessThan(
      mockOpenCode.mock.invocationCallOrder[0],
    )
    expect(mockOpenCode).toHaveBeenCalledWith(expectedResolved(initializedConfig))
  })

  it('fails closed for an unknown runtime without invoking any adapter', async () => {
    const unknownConfig = {
      ...config,
      runtimeType: 'future-runtime',
    } as unknown as WorkerStartConfig

    await expect(
      loadWorkerSession(unknownConfig, { daemonBaseUrl: 'http://127.0.0.1:9689' }),
    ).rejects.toThrow(/future-runtime/)
    expect(mockPi).not.toHaveBeenCalled()
    expect(mockKimi).not.toHaveBeenCalled()
    expect(mockOpenCode).not.toHaveBeenCalled()
    expect(mockMimo).not.toHaveBeenCalled()
    expect(mockGoose).not.toHaveBeenCalled()
    expect(mockQwen).not.toHaveBeenCalled()
    expect(mockCodeBuddy).not.toHaveBeenCalled()
    expect(mockClaude).not.toHaveBeenCalled()
    expect(mockCodex).not.toHaveBeenCalled()
    expect(mockDeepSeekHarness).not.toHaveBeenCalled()
  })
})
