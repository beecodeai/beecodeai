import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  resolveIdentity: vi.fn(),
  createLaunch: vi.fn(),
  createSession: vi.fn(),
  readCredential: vi.fn(),
  readLoginState: vi.fn(),
}))

vi.mock('../../src/runtime/codebuddy/context', () => ({
  resolveCodeBuddyIdentity: mocks.resolveIdentity,
  createCodeBuddySdkLaunch: mocks.createLaunch,
}))
vi.mock('../../src/runtime/codebuddy/login-state', () => ({
  readCodeBuddyLoginState: mocks.readLoginState,
}))

let mockSession: {
  connect: ReturnType<typeof vi.fn>
  getAvailableModels: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}

vi.mock('@tencent-ai/agent-sdk', () => ({
  unstable_v2_createSession: (...args: unknown[]) => mocks.createSession(...args),
}))
vi.mock('../../src/runtime/engine-credentials', () => ({
  readEngineCredential: mocks.readCredential,
  readEngineCredentialSecret: vi.fn(),
  probeEngineLogin: vi.fn(),
}))

import { getBeecodeaiDir } from '../../src/env-config'
import {
  handleAgentModelOptions,
  handleRuntimeInfo,
  handleRuntimeInstall,
} from '../../src/handlers/runtime'
import type { HandlerCtx } from '../../src/rpc'
import { clearCodeBuddyModelCache } from '../../src/runtime/codebuddy/model-cache'
import { setToolInstaller, type ToolInstaller } from '../../src/services/tool-installer'
import type { SessionRegistry } from '../../src/session/registry'

function makeCtx(): HandlerCtx {
  return { registry: {} as SessionRegistry, requestId: 'test-request-id' }
}

beforeEach(() => {
  vi.clearAllMocks()
  // The 30-minute model cache is process-wide; clear it so each case starts cold.
  clearCodeBuddyModelCache()
  mocks.readLoginState.mockResolvedValue({ state: 'logged-in', accountName: null })
  mocks.resolveIdentity.mockResolvedValue({
    executable: '/home/user/.local/bin/codebuddy',
    nodeExecutable: '/usr/local/bin/node',
    environment: {
      PATH: '/home/user/.local/bin:/usr/bin',
      HOME: '/home/user',
      CODEBUDDY_CONFIG_DIR: '/home/user/.codebuddy',
    },
    identityEnvironment: {
      HOME: '/home/user',
      CODEBUDDY_CONFIG_DIR: '/home/user/.codebuddy',
    },
  })
  mocks.createLaunch.mockReturnValue({ path: '/managed/codebuddy/model-list/codebuddy.exe' })
  mockSession = {
    connect: vi.fn().mockResolvedValue(undefined),
    getAvailableModels: vi.fn().mockResolvedValue([
      { modelId: 'model-a', name: 'Model A', description: 'desc-a' },
      { modelId: 'model-b', name: '', description: '' },
      { modelId: '  ', name: 'Invalid empty ID', description: '' },
    ]),
    close: vi.fn().mockResolvedValue(undefined),
  }
  mocks.createSession.mockReturnValue(mockSession)
  mocks.readCredential.mockResolvedValue({
    state: 'logged-in',
    origin: 'login',
    modelId: '',
    modelApi: 'openai.chat',
    baseUrl: null,
    canFetchKey: false,
  })
})

describe('handleAgentModelOptions — CodeBuddy', () => {
  it('returns every official concrete model and prepends the default entry', async () => {
    const result = await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })

    expect(result).toEqual({
      modelApis: ['openai.chat'],
      defaultModelApi: 'openai.chat',
      providerRecommendations: [],
      reasoningEfforts: [null, 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      contextCompaction: {
        supported: true,
        defaultPercent: 70,
        minPercent: 30,
        maxPercent: 70,
        maxEffectivePercent: 70,
        maxEffectiveReserveTokens: null,
        effectiveWindowLimitTokens: null,
        maxPercentWithoutWindow: 70,
        requiresContextWindow: false,
      },
      toolsModes: [],
      builtinModels: {
        supported: true,
        loggedIn: true,
        status: 'ok',
        account: null,
        items: [
          { value: '', displayName: '默认模型', description: '使用该编程引擎自身登录与默认模型' },
          { value: 'model-a', displayName: 'Model A', description: 'desc-a' },
          { value: 'model-b', displayName: 'model-b', description: '' },
        ],
        emptyMessage: '',
      },
    })
    expect(result.builtinModels.items.slice(1).every((item) => item.value.length > 0)).toBe(true)
    expect(mockSession.getAvailableModels).toHaveBeenCalledTimes(1)
    expect(mockSession.close).toHaveBeenCalledTimes(1)
  })

  it('uses the same resolved executable and identity environment as CodeBuddy Sessions', async () => {
    await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })

    expect(mocks.createLaunch).toHaveBeenCalledWith(
      expect.objectContaining({
        executable: '/home/user/.local/bin/codebuddy',
        nodeExecutable: '/usr/local/bin/node',
      }),
    )
    expect(mocks.createSession).toHaveBeenCalledWith({
      cwd: getBeecodeaiDir(),
      pathToCodebuddyCode: '/managed/codebuddy/model-list/codebuddy.exe',
      permissionMode: 'bypassPermissions',
      env: expect.objectContaining({
        HOME: '/home/user',
        CODEBUDDY_CONFIG_DIR: '/home/user/.codebuddy',
      }),
      settingSources: ['project'],
    })
  })

  it('reuses the cached list for the same account and refreshes it when the account changes', async () => {
    await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })
    await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })

    expect(mockSession.getAvailableModels).toHaveBeenCalledTimes(1)

    mocks.readLoginState.mockResolvedValue({ state: 'logged-in', accountName: 'another' })
    await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })

    expect(mockSession.getAvailableModels).toHaveBeenCalledTimes(2)
  })

  it('preserves the real SDK failure message instead of guessing login state', async () => {
    mockSession.connect.mockRejectedValue(new Error('request illegal'))

    const result = await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })

    expect(result.builtinModels).toEqual({
      supported: true,
      loggedIn: true,
      status: 'read-failed',
      account: null,
      items: [],
      emptyMessage: '读取 CodeBuddy 模型列表失败：request illegal',
    })
    expect(mockSession.close).toHaveBeenCalledTimes(1)
  })

  it('reports a missing CodeBuddy executable without starting the SDK', async () => {
    mocks.resolveIdentity.mockResolvedValue(undefined)

    const result = await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })

    expect(result.builtinModels.emptyMessage).toBe('CodeBuddy 未安装或无法启动')
    expect(mocks.createSession).not.toHaveBeenCalled()
  })

  it('passes the shared Windows launch executable to the SDK', async () => {
    mocks.createLaunch.mockReturnValue({
      path: 'C:\\Users\\tester\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy',
      executable: 'node',
    })

    await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })

    expect(mocks.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ executable: 'node' }),
    )
  })
})

describe('handleAgentModelOptions — default builtin model', () => {
  it('returns a single default entry for non-CodeBuddy engines without starting CodeBuddy', async () => {
    const result = await handleAgentModelOptions(makeCtx(), { runtimeType: 'claude' })

    expect(result).toEqual({
      modelApis: ['anthropic.messages'],
      defaultModelApi: 'anthropic.messages',
      providerRecommendations: [],
      reasoningEfforts: [null, 'low', 'medium', 'high', 'xhigh', 'max'],
      contextCompaction: {
        supported: true,
        defaultPercent: 80,
        minPercent: 30,
        maxPercent: 90,
        maxEffectivePercent: 90,
        maxEffectiveReserveTokens: 33_000,
        effectiveWindowLimitTokens: null,
        maxPercentWithoutWindow: 80,
        requiresContextWindow: false,
      },
      toolsModes: [],
      builtinModels: {
        supported: true,
        loggedIn: true,
        account: null,
        items: [
          { value: '', displayName: '默认模型', description: '使用该编程引擎自身登录与默认模型' },
        ],
        emptyMessage: '',
      },
    })
    expect(mocks.createSession).not.toHaveBeenCalled()
  })

  it('returns the default entry for DeepSeek Harness as well', async () => {
    const result = await handleAgentModelOptions(makeCtx(), { runtimeType: 'deepseekharness' })
    expect(result.builtinModels.supported).toBe(true)
    expect(result.builtinModels.items).toEqual([
      { value: '', displayName: '默认模型', description: '使用该编程引擎自身登录与默认模型' },
    ])
    expect(mocks.createSession).not.toHaveBeenCalled()
  })
})

describe('handleAgentModelOptions — model API order', () => {
  it('orders DeepSeek Harness protocols as OpenAI-compatible first, then Anthropic, then OpenAI Responses', async () => {
    const result = await handleAgentModelOptions(makeCtx(), { runtimeType: 'deepseekharness' })

    expect(result.modelApis).toEqual(['openai.chat', 'anthropic.messages', 'openai.responses'])
  })

  it('recommends Anthropic Messages only for an official DeepSeek provider on a supporting runtime', async () => {
    const official = await handleAgentModelOptions(makeCtx(), {
      runtimeType: 'deepseekharness',
      providers: [{ id: 1, anthropicUrl: 'https://api.deepseek.com/anthropic', openaiUrl: null }],
    })
    expect(official.providerRecommendations[0]?.modelApi).toBe('anthropic.messages')
    expect(official.providerRecommendations[0]?.defaultContextWindows).toEqual({
      'anthropic.messages': 1_000_000,
      'openai.chat': 262_144,
      'openai.responses': 262_144,
    })

    const nonOfficial = await handleAgentModelOptions(makeCtx(), {
      runtimeType: 'deepseekharness',
      providers: [{ id: 2, anthropicUrl: 'https://example.example/v1', openaiUrl: null }],
    })
    expect(nonOfficial.providerRecommendations[0]?.modelApi).toBeNull()
    expect(nonOfficial.providerRecommendations[0]?.defaultContextWindows).toEqual({
      'anthropic.messages': 262_144,
      'openai.chat': 262_144,
      'openai.responses': 262_144,
    })

    const unsupportedRuntime = await handleAgentModelOptions(makeCtx(), {
      runtimeType: 'codex',
      providers: [{ id: 3, anthropicUrl: 'https://api.deepseek.com/anthropic', openaiUrl: null }],
    })
    expect(unsupportedRuntime.providerRecommendations[0]?.modelApi).toBeNull()
    expect(unsupportedRuntime.providerRecommendations[0]?.defaultContextWindows).toBeNull()

    const noProvider = await handleAgentModelOptions(makeCtx(), { runtimeType: 'deepseekharness' })
    expect(noProvider.providerRecommendations).toEqual([])
  })

  it('recommends OpenAI compatible for an official MiMo provider and keeps DeepSeek recommendations', async () => {
    const mimoOfficial = await handleAgentModelOptions(makeCtx(), {
      runtimeType: 'mimocode',
      providers: [{ id: 1, anthropicUrl: null, openaiUrl: 'https://api.xiaomimimo.com/v1' }],
    })
    expect(mimoOfficial.providerRecommendations[0]?.modelApi).toBe('openai.chat')

    const mimoNonOfficial = await handleAgentModelOptions(makeCtx(), {
      runtimeType: 'mimocode',
      providers: [{ id: 2, anthropicUrl: null, openaiUrl: 'https://proxy.example/v1' }],
    })
    expect(mimoNonOfficial.providerRecommendations[0]?.modelApi).toBeNull()

    const mimoDeepSeek = await handleAgentModelOptions(makeCtx(), {
      runtimeType: 'mimocode',
      providers: [{ id: 3, anthropicUrl: 'https://api.deepseek.com/anthropic', openaiUrl: null }],
    })
    expect(mimoDeepSeek.providerRecommendations[0]?.modelApi).toBe('anthropic.messages')

    const otherRuntimeDeepSeek = await handleAgentModelOptions(makeCtx(), {
      runtimeType: 'opencode',
      providers: [{ id: 4, anthropicUrl: 'https://api.deepseek.com/anthropic', openaiUrl: null }],
    })
    expect(otherRuntimeDeepSeek.providerRecommendations[0]?.modelApi).toBe('anthropic.messages')
  })

  it.each(['opencode', 'goose', 'mimocode', 'qwencode', 'kimicode', 'pi'])(
    'prefers the OpenAI-compatible protocol for %s',
    async (runtimeType) => {
      const result = await handleAgentModelOptions(makeCtx(), { runtimeType })

      expect(result.modelApis).toEqual(['openai.chat', 'anthropic.messages'])
    },
  )

  it('exposes tools modes per runtime: DSH PTC first, Pi standard first', async () => {
    const dsh = await handleAgentModelOptions(makeCtx(), { runtimeType: 'deepseekharness' })
    expect(dsh.toolsModes).toEqual(['ptc', 'native'])

    const pi = await handleAgentModelOptions(makeCtx(), { runtimeType: 'pi' })
    expect(pi.toolsModes).toEqual(['native', 'codemode'])

    for (const runtimeType of [
      'claude',
      'codex',
      'opencode',
      'codebuddy',
      'goose',
      'mimocode',
      'qwencode',
      'kimicode',
    ]) {
      const result = await handleAgentModelOptions(makeCtx(), { runtimeType })
      expect(result.toolsModes, runtimeType).toEqual([])
    }
  })

  it('exposes reasoning efforts per runtime with the default first', async () => {
    const dsh = await handleAgentModelOptions(makeCtx(), { runtimeType: 'deepseekharness' })
    expect(dsh.reasoningEfforts).toEqual([null, 'low', 'high', 'max'])

    const cases = [
      ['opencode', [null, 'low', 'medium', 'high'], ['openai.chat']],
      ['codebuddy', [null, 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], undefined],
      ['goose', [null, 'low', 'medium', 'high', 'max'], undefined],
      ['mimocode', [null, 'low', 'medium', 'high'], ['openai.chat']],
      ['qwencode', [null, 'low', 'medium', 'high', 'xhigh', 'max'], undefined],
      ['kimicode', [null, 'low', 'medium', 'high'], undefined],
      ['pi', [null, 'low', 'medium', 'high', 'xhigh', 'max'], undefined],
    ] as const
    for (const [runtimeType, reasoningEfforts, reasoningEffortModelApis] of cases) {
      const result = await handleAgentModelOptions(makeCtx(), { runtimeType })
      expect(result.reasoningEfforts, runtimeType).toEqual(reasoningEfforts)
      expect(result.reasoningEffortModelApis, runtimeType).toEqual(reasoningEffortModelApis)
    }
  })
})

describe('handleRuntimeInfo — wire contract', () => {
  it('ignores unknown inbound fields', async () => {
    await expect(handleRuntimeInfo(makeCtx(), { unexpected: true })).resolves.toMatchObject({
      items: expect.any(Array),
    })
  })

  it('returns Runtime info through the strict outbound schema', async () => {
    await expect(handleRuntimeInfo(makeCtx(), {})).resolves.toEqual({
      items: expect.arrayContaining([
        expect.objectContaining({
          type: expect.any(String),
          supportsBuiltinModels: expect.any(Boolean),
          included: expect.any(Boolean),
          deliveryLevel: expect.stringMatching(/^(required|bestEffort)$/),
          execution: expect.stringMatching(/^(embedded|externalProduct)$/),
          registered: expect.any(Boolean),
          availability: expect.stringMatching(/^(available|unavailable)$/),
        }),
      ]),
    })
  })
})

describe('handleRuntimeInstall — wire contract', () => {
  it('installs the compat.max target for engines that accept a version', async () => {
    const install = vi.fn(() => ({ installing: true }))
    setToolInstaller({ install } as unknown as ToolInstaller)
    try {
      await handleRuntimeInstall(makeCtx(), {
        runtimeType: 'claude',
        compat: { min: null, max: '2.1.289' },
      })
      expect(install).toHaveBeenCalledWith('claude', { version: '2.1.289' })
    } finally {
      setToolInstaller(undefined)
    }
  })

  it('ignores compat.max for engines that cannot pin a version', async () => {
    const install = vi.fn(() => ({ installing: true }))
    setToolInstaller({ install } as unknown as ToolInstaller)
    try {
      await handleRuntimeInstall(makeCtx(), {
        runtimeType: 'qwencode',
        compat: { min: null, max: '2.1.289' },
      })
      expect(install).toHaveBeenCalledWith('qwencode', undefined)
    } finally {
      setToolInstaller(undefined)
    }
  })

  it('returns only installing and drops phase / elapsed / detail fields', async () => {
    setToolInstaller({
      install: () => ({ installing: true, phase: 'preparing', elapsedMs: 3 }),
    } as unknown as ToolInstaller)
    try {
      await expect(handleRuntimeInstall(makeCtx(), { runtimeType: 'claude' })).resolves.toEqual({
        installing: true,
      })
    } finally {
      setToolInstaller(undefined)
    }
  })
})
