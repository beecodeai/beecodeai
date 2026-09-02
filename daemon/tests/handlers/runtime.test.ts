/**
 * handlers/runtime.ts 单元测试 — modelOptions + TTL 缓存
 *
 * Mock @tencent-ai/agent-sdk 避免实际启动 CLI 进程。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockResolveCodeBuddyLaunch, mockResolveExternalProduct } = vi.hoisted(() => ({
  mockResolveCodeBuddyLaunch: vi.fn(),
  mockResolveExternalProduct: vi.fn(),
}))

vi.mock('../../src/runtime/external-product', () => ({
  resolveExternalProduct: mockResolveExternalProduct,
}))

vi.mock('../../src/runtime/codebuddy/launch', () => ({
  resolveCodeBuddyLaunch: mockResolveCodeBuddyLaunch,
}))

// 构造 mock session，每个测试动态控制其行为
let mockSession: {
  connect: ReturnType<typeof vi.fn>
  getAvailableModelsRaw: ReturnType<typeof vi.fn>
  getAvailableModels: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}

const mockSessionFactory = vi.fn(() => mockSession)

vi.mock('@tencent-ai/agent-sdk', () => ({
  unstable_v2_createSession: (...args: unknown[]) => mockSessionFactory(...args),
}))

import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

// 延迟导入，确保 mock 先生在模块加载前生效
async function loadModule() {
  const mod = await import('../../src/handlers/runtime.js')
  return mod
}

function makeCtx(): HandlerCtx {
  return {
    registry: {} as SessionRegistry,
    requestId: 'test-request-id',
  }
}

/** 构造成功响应的原始模型数据 */
function fakeRawModels() {
  return [
    { id: 'model-a', name: 'Model A', description: 'desc-a', modelType: 'built-in' },
    { id: 'model-b', name: 'Model B', description: 'desc-b' },
  ]
}

/** 构造成功响应期望的返回结果 */
function expectedSuccessResult() {
  return {
    modelApis: ['openai.chat'],
    reasoningEfforts: [null],
    builtinModels: {
      supported: true,
      loggedIn: true,
      account: null,
      items: [
        {
          value: '',
          displayName: '默认模型',
          description: '使用 CodeBuddy 登录后的默认模型',
        },
        { value: 'model-a', displayName: 'Model A', description: 'desc-a' },
        { value: 'model-b', displayName: 'Model B', description: 'desc-b' },
      ],
      emptyMessage: '',
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockResolveExternalProduct.mockResolvedValue({
    executable: '/home/user/.local/bin/codebuddy',
    version: '2.119.4',
  })
  mockResolveCodeBuddyLaunch.mockReturnValue({
    path: '/managed/codebuddy/model-list/codebuddy.exe',
  })
  mockSession = {
    connect: vi.fn().mockResolvedValue(undefined),
    getAvailableModelsRaw: vi.fn().mockResolvedValue(fakeRawModels()),
    getAvailableModels: vi.fn().mockResolvedValue([]),
    close: vi.fn(),
  }
})

// ──────────────────────────────────────────────────────────────────────
// 缓存行为
// ──────────────────────────────────────────────────────────────────────

describe('handleAgentModelOptions — 缓存', () => {
  it('首次调用走完整流程并写入缓存', async () => {
    const { handleAgentModelOptions, clearModelListCache } = await loadModule()
    clearModelListCache()

    const result = await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })

    expect(result).toEqual(expectedSuccessResult())
    expect(mockResolveExternalProduct).toHaveBeenCalledWith('codebuddy')
    expect(mockResolveCodeBuddyLaunch).toHaveBeenCalledWith(
      '/home/user/.local/bin/codebuddy',
      expect.stringMatching(/codebuddy-executables\/model-list$/),
    )
    expect(mockSessionFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        pathToCodebuddyCode: '/managed/codebuddy/model-list/codebuddy.exe',
      }),
    )
    expect(mockSessionFactory).toHaveBeenCalledTimes(1)
    expect(mockSession.connect).toHaveBeenCalledTimes(1)
    expect(mockSession.getAvailableModelsRaw).toHaveBeenCalledTimes(1)
    expect(mockSession.close).toHaveBeenCalledTimes(1)
  })

  it('缓存命中后不调用 SDK', async () => {
    const { handleAgentModelOptions, clearModelListCache } = await loadModule()
    clearModelListCache()

    // 首次 → 写入缓存
    await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })
    expect(mockSessionFactory).toHaveBeenCalledTimes(1)

    // 第二次 → 命中缓存
    const result2 = await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })

    expect(result2).toEqual(expectedSuccessResult())
    // SDK 只调用了一次
    expect(mockSessionFactory).toHaveBeenCalledTimes(1)
  })

  it('失败结果不缓存，下次重试走完整流程', async () => {
    const { handleAgentModelOptions, clearModelListCache } = await loadModule()
    clearModelListCache()

    // 模拟 SDK 抛出非 auth 错误
    mockSession.connect.mockRejectedValue(new Error('Boom'))

    const result1 = await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })
    expect(result1.builtinModels.supported).toBe(true)
    expect(result1.builtinModels.loggedIn).toBe(false)
    expect(result1.builtinModels.emptyMessage).toContain('Boom')

    // 修复错误
    mockSession.connect.mockResolvedValue(undefined)

    // 第二次 → 没命中缓存，重新走完整流程
    const result2 = await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })
    expect(result2).toEqual(expectedSuccessResult())
    expect(mockSessionFactory).toHaveBeenCalledTimes(2)
  })

  it('auth 错误返回 NOT_LOGGED_IN 且不缓存', async () => {
    const { handleAgentModelOptions, clearModelListCache } = await loadModule()
    clearModelListCache()

    mockSession.connect.mockRejectedValue(new Error('Authentication failed: unauthorized'))

    const result = await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })
    expect(result).toEqual({
      modelApis: ['openai.chat'],
      reasoningEfforts: [null],
      builtinModels: {
        supported: true,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '请先在终端执行 codebuddy login 登录，登录后可使用内置模型',
      },
    })
  })

  it('CodeBuddy 未安装时返回准确提示且不启动 SDK', async () => {
    const { handleAgentModelOptions, clearModelListCache } = await loadModule()
    clearModelListCache()
    mockResolveExternalProduct.mockResolvedValue(undefined)

    const result = await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })

    expect(result).toEqual({
      modelApis: ['openai.chat'],
      reasoningEfforts: [null],
      builtinModels: {
        supported: true,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: 'CodeBuddy 未安装或无法启动',
      },
    })
    expect(mockResolveCodeBuddyLaunch).not.toHaveBeenCalled()
    expect(mockSessionFactory).not.toHaveBeenCalled()
  })

  it('Windows npm 安装使用共享启动参数', async () => {
    const { handleAgentModelOptions, clearModelListCache } = await loadModule()
    clearModelListCache()
    mockResolveCodeBuddyLaunch.mockReturnValue({
      path: 'C:\\Users\\tester\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy',
      executable: 'node',
    })

    await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })

    expect(mockSessionFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        pathToCodebuddyCode:
          'C:\\Users\\tester\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy',
        executable: 'node',
      }),
    )
  })
})

// ──────────────────────────────────────────────────────────────────────
// 不支持的 runtime
// ──────────────────────────────────────────────────────────────────────

describe('handleAgentModelOptions — 不支持的内置模型', () => {
  it('claude 返回 NOT_SUPPORTED 且不触发 SDK', async () => {
    const { handleAgentModelOptions } = await loadModule()

    const result = await handleAgentModelOptions(makeCtx(), { runtimeType: 'claude' })

    expect(result).toEqual({
      modelApis: ['anthropic.messages'],
      reasoningEfforts: [null, 'low', 'medium', 'high', 'xhigh', 'max'],
      builtinModels: {
        supported: false,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '当前 Runtime 不支持内置模型，请使用自配模型',
      },
    })
    expect(mockSessionFactory).not.toHaveBeenCalled()
  })
})

// ──────────────────────────────────────────────────────────────────────
// getAvailableModelsRaw 降级
// ──────────────────────────────────────────────────────────────────────

describe('handleAgentModelOptions — 降级到 getAvailableModels', () => {
  it('getAvailableModelsRaw 失败时降级到 getAvailableModels', async () => {
    const { handleAgentModelOptions, clearModelListCache } = await loadModule()
    clearModelListCache()

    mockSession.getAvailableModelsRaw.mockRejectedValue(new Error('not supported'))
    mockSession.getAvailableModels.mockResolvedValue([
      { modelId: 'fallback-model', name: 'Fallback', description: 'fb' },
    ])

    const result = await handleAgentModelOptions(makeCtx(), { runtimeType: 'codebuddy' })

    expect(result.builtinModels.items).toHaveLength(2) // 默认模型 + fallback
    expect(result.builtinModels.items[1]).toEqual({
      value: 'fallback-model',
      displayName: 'Fallback',
      description: 'fb',
    })
  })
})

describe('handleRuntimeInfo — strict wire contract', () => {
  it('rejects unknown inbound fields before reading the Runtime manager', async () => {
    const { handleRuntimeInfo } = await loadModule()
    await expect(handleRuntimeInfo(makeCtx(), { unexpected: true })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('returns Runtime info through the strict outbound schema', async () => {
    const { handleRuntimeInfo } = await loadModule()
    await expect(handleRuntimeInfo(makeCtx(), {})).resolves.toEqual({
      items: expect.arrayContaining([
        expect.objectContaining({
          type: expect.any(String),
          name: expect.any(String),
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
