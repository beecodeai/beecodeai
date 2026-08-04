import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerStartConfig } from '../../../src/runtime/worker/worker-protocol'

const {
  mockPi,
  mockKimi,
  mockOpenCode,
  mockMimo,
  mockGoose,
  mockQwen,
  mockCodeBuddy,
  mockClaude,
  mockCodex,
} = vi.hoisted(() => ({
  mockPi: vi.fn(),
  mockKimi: vi.fn(),
  mockOpenCode: vi.fn(),
  mockMimo: vi.fn(),
  mockGoose: vi.fn(),
  mockQwen: vi.fn(),
  mockCodeBuddy: vi.fn(),
  mockClaude: vi.fn(),
  mockCodex: vi.fn(),
}))

vi.mock('../../../src/runtime/pi/worker-adapter.js', () => ({
  createPiWorkerSession: (...args: unknown[]) => mockPi(...args),
}))
vi.mock('../../../src/runtime/kimicode/worker-adapter.js', () => ({
  createKimiWorkerSession: (...args: unknown[]) => mockKimi(...args),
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

const config: WorkerStartConfig = {
  runtimeType: 'opencode',
  sessionId: 's1',
  taskId: 't1',
  agentId: 'a1',
  workdir: '/work',
  messageStorePath: '/messages.sqlite',
  runtimeEnv: {},
  providerEnv: { OPENCODE_PROVIDER_ID: 'provider-a' },
}

describe('loadWorkerSession', () => {
  beforeEach(() => vi.clearAllMocks())

  it('routes OpenCode exclusively to the V2 Worker adapter', async () => {
    const session = { runtimeSessionId: 'ses-opencode' }
    mockOpenCode.mockResolvedValue(session)

    await expect(loadWorkerSession(config)).resolves.toBe(session)
    expect(mockOpenCode).toHaveBeenCalledWith(config)
    expect(mockPi).not.toHaveBeenCalled()
    expect(mockKimi).not.toHaveBeenCalled()
    expect(mockMimo).not.toHaveBeenCalled()
  })

  it('routes MiMo exclusively to the V1 Worker adapter', async () => {
    const mimoConfig: WorkerStartConfig = { ...config, runtimeType: 'mimocode' }
    const session = { runtimeSessionId: 'ses-mimo' }
    mockMimo.mockResolvedValue(session)

    await expect(loadWorkerSession(mimoConfig)).resolves.toBe(session)
    expect(mockMimo).toHaveBeenCalledWith(mimoConfig)
    expect(mockOpenCode).not.toHaveBeenCalled()
    expect(mockPi).not.toHaveBeenCalled()
    expect(mockKimi).not.toHaveBeenCalled()
  })

  it('routes Qwen exclusively to its Worker adapter', async () => {
    const qwenConfig: WorkerStartConfig = { ...config, runtimeType: 'qwencode' }
    const session = { runtimeSessionId: 'ses-qwen' }
    mockQwen.mockResolvedValue(session)

    await expect(loadWorkerSession(qwenConfig)).resolves.toBe(session)
    expect(mockQwen).toHaveBeenCalledWith(qwenConfig)
    expect(mockOpenCode).not.toHaveBeenCalled()
    expect(mockMimo).not.toHaveBeenCalled()
    expect(mockPi).not.toHaveBeenCalled()
    expect(mockKimi).not.toHaveBeenCalled()
  })

  it('routes CodeBuddy exclusively to its Worker adapter', async () => {
    const codebuddyConfig = { ...config, runtimeType: 'codebuddy' } as WorkerStartConfig
    const session = { runtimeSessionId: 'codebuddy-native-id' }
    mockCodeBuddy.mockResolvedValue(session)

    await expect(loadWorkerSession(codebuddyConfig)).resolves.toBe(session)
    expect(mockCodeBuddy).toHaveBeenCalledWith(codebuddyConfig)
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

    await expect(loadWorkerSession(claudeConfig)).resolves.toBe(session)
    expect(mockClaude).toHaveBeenCalledWith(claudeConfig)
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

    await expect(loadWorkerSession(codexConfig)).resolves.toBe(session)
    expect(mockCodex).toHaveBeenCalledWith(codexConfig)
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

    await expect(loadWorkerSession(gooseConfig)).resolves.toBe(session)
    expect(mockGoose).toHaveBeenCalledWith(gooseConfig)
    expect(mockOpenCode).not.toHaveBeenCalled()
  })

  it('fails closed for an unknown runtime without invoking any adapter', async () => {
    const unknownConfig = {
      ...config,
      runtimeType: 'future-runtime',
    } as unknown as WorkerStartConfig

    await expect(loadWorkerSession(unknownConfig)).rejects.toThrow(/future-runtime/)
    expect(mockPi).not.toHaveBeenCalled()
    expect(mockKimi).not.toHaveBeenCalled()
    expect(mockOpenCode).not.toHaveBeenCalled()
    expect(mockMimo).not.toHaveBeenCalled()
    expect(mockGoose).not.toHaveBeenCalled()
    expect(mockQwen).not.toHaveBeenCalled()
    expect(mockCodeBuddy).not.toHaveBeenCalled()
    expect(mockClaude).not.toHaveBeenCalled()
    expect(mockCodex).not.toHaveBeenCalled()
  })
})
