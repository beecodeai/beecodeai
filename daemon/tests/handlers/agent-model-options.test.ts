import { beforeEach, describe, expect, it, vi } from 'vitest'

const deps = vi.hoisted(() => ({
  readCodeBuddyLoginState: vi.fn(),
  resolveCodeBuddyIdentity: vi.fn(),
  createCodeBuddySdkLaunch: vi.fn(),
  getLoginEnvironment: vi.fn(),
  createSession: vi.fn(),
  readSettledCodeBuddyModels: vi.fn(),
}))

vi.mock('../../src/runtime/codebuddy/login-state', () => ({
  readCodeBuddyLoginState: deps.readCodeBuddyLoginState,
}))
vi.mock('../../src/runtime/codebuddy/context', () => ({
  resolveCodeBuddyIdentity: deps.resolveCodeBuddyIdentity,
  createCodeBuddySdkLaunch: deps.createCodeBuddySdkLaunch,
}))
vi.mock('../../src/services/login-shell', () => ({
  getLoginEnvironment: deps.getLoginEnvironment,
}))
vi.mock('@tencent-ai/agent-sdk', () => ({
  unstable_v2_createSession: deps.createSession,
}))
vi.mock('../../src/runtime/codebuddy/model-catalog', () => ({
  readSettledCodeBuddyModels: deps.readSettledCodeBuddyModels,
}))

import { handleAgentModelOptions } from '../../src/handlers/runtime'
import type { HandlerCtx } from '../../src/rpc'
import { clearCodeBuddyModelCache } from '../../src/runtime/codebuddy/model-cache'

const ctx = { requestId: 'request-model-options' } as HandlerCtx
const params = { runtimeType: 'codebuddy' as const, providers: [] }

function session(overrides: Record<string, unknown> = {}) {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    getAvailableModels: vi.fn().mockResolvedValue([]),
    close: vi.fn(),
    ...overrides,
  }
}

describe('agent/modelOptions — CodeBuddy 空态 status', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearCodeBuddyModelCache()
    deps.getLoginEnvironment.mockResolvedValue({})
    deps.readSettledCodeBuddyModels.mockImplementation(
      async (current: { getAvailableModels: () => Promise<unknown[]> }) => ({
        models: await current.getAvailableModels(),
        cacheable: true,
      }),
    )
  })

  it('未登录：不启 CLI，返回 logged-out', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue({ state: 'none', accountName: null })
    deps.resolveCodeBuddyIdentity.mockResolvedValue({
      executable: '/cb',
      nodeExecutable: '/n',
      environment: {},
    })

    const result = await handleAgentModelOptions(ctx, params)

    expect(result.builtinModels).toMatchObject({
      supported: true,
      loggedIn: false,
      status: 'logged-out',
      items: [],
    })
    expect(deps.createSession).not.toHaveBeenCalled()
  })

  it('未安装：status=not-installed，且不启 CLI', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue({ state: 'none', accountName: null })
    deps.resolveCodeBuddyIdentity.mockResolvedValue(undefined)

    const result = await handleAgentModelOptions(ctx, params)

    expect(result.builtinModels).toMatchObject({
      loggedIn: false,
      status: 'not-installed',
      items: [],
      emptyMessage: 'CodeBuddy 未安装或无法启动',
    })
    expect(deps.createSession).not.toHaveBeenCalled()
  })

  it('已登录：返回 ok 与模型列表，第一项是默认模型', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue({
      state: 'logged-in',
      accountName: '测试账号',
    })
    deps.resolveCodeBuddyIdentity.mockResolvedValue({
      executable: '/cb',
      nodeExecutable: '/n',
      environment: {},
    })
    deps.createCodeBuddySdkLaunch.mockReturnValue({ path: '/cb', executable: '/n' })
    deps.createSession.mockReturnValue(
      session({
        getAvailableModels: vi
          .fn()
          .mockResolvedValue([{ modelId: 'hy4-preview', name: 'Hy4 preview', description: '' }]),
      }),
    )

    const result = await handleAgentModelOptions(ctx, params)

    expect(result.builtinModels).toMatchObject({ loggedIn: true, status: 'ok' })
    expect(result.builtinModels.items.map((item) => item.value)).toEqual(['', 'hy4-preview'])
  })

  it('已登录但列表为空：status=empty', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue({
      state: 'logged-in',
      accountName: '测试账号',
    })
    deps.resolveCodeBuddyIdentity.mockResolvedValue({
      executable: '/cb',
      nodeExecutable: '/n',
      environment: {},
    })
    deps.createCodeBuddySdkLaunch.mockReturnValue({ path: '/cb', executable: '/n' })
    deps.createSession.mockReturnValue(session())

    const result = await handleAgentModelOptions(ctx, params)

    expect(result.builtinModels).toMatchObject({
      loggedIn: true,
      status: 'empty',
      items: [],
    })
  })

  it('原生二进制：不带 executable，直读一次并返回', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue({
      state: 'logged-in',
      accountName: '测试账号',
    })
    deps.resolveCodeBuddyIdentity.mockResolvedValue({
      executable: '/cb-native',
      environment: {},
    })
    deps.createCodeBuddySdkLaunch.mockReturnValue({ path: '/cb-native.exe' })
    deps.createSession.mockReturnValue(
      session({
        getAvailableModels: vi
          .fn()
          .mockResolvedValue([{ modelId: 'hy4std', name: 'Hy4', description: '' }]),
      }),
    )

    const result = await handleAgentModelOptions(ctx, params)

    expect(result.builtinModels.items.map((item) => item.value)).toEqual(['', 'hy4std'])
    expect(deps.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ pathToCodebuddyCode: '/cb-native.exe' }),
    )
    expect(deps.createSession.mock.calls[0]?.[0]).not.toHaveProperty('executable')
  })

  it('缓存命中：第二次不重复启动 CLI', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue({
      state: 'logged-in',
      accountName: '测试账号',
    })
    deps.resolveCodeBuddyIdentity.mockResolvedValue({
      executable: '/cb',
      nodeExecutable: '/n',
      environment: {},
    })
    deps.createCodeBuddySdkLaunch.mockReturnValue({ path: '/cb', executable: '/n' })
    deps.createSession.mockReturnValue(
      session({
        getAvailableModels: vi
          .fn()
          .mockResolvedValue([{ modelId: 'hy4std', name: 'Hy4', description: '' }]),
      }),
    )

    const first = await handleAgentModelOptions(ctx, params)
    const second = await handleAgentModelOptions(ctx, params)

    expect(deps.createSession).toHaveBeenCalledTimes(1)
    expect(second.builtinModels).toEqual(first.builtinModels)
  })

  it('读取模型列表失败：如实上报 loggedIn=true + status=read-failed', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue({
      state: 'logged-in',
      accountName: '测试账号',
    })
    deps.resolveCodeBuddyIdentity.mockResolvedValue({
      executable: '/cb',
      nodeExecutable: '/n',
      environment: {},
    })
    deps.createCodeBuddySdkLaunch.mockReturnValue({ path: '/cb', executable: '/n' })
    deps.createSession.mockReturnValue(
      session({ connect: vi.fn().mockRejectedValue(new Error('Authentication required')) }),
    )

    const result = await handleAgentModelOptions(ctx, params)

    expect(result.builtinModels).toMatchObject({
      loggedIn: true,
      status: 'read-failed',
      items: [],
    })
    expect(result.builtinModels.emptyMessage).toContain('读取 CodeBuddy 模型列表失败')
  })

  it('可能还是 fallback 的清单（cacheable=false）不写缓存', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue({
      state: 'logged-in',
      accountName: '测试账号',
    })
    deps.resolveCodeBuddyIdentity.mockResolvedValue({
      executable: '/cb',
      nodeExecutable: '/n',
      environment: {},
    })
    deps.createCodeBuddySdkLaunch.mockReturnValue({ path: '/cb', executable: '/n' })
    deps.createSession.mockReturnValue(
      session({
        getAvailableModels: vi
          .fn()
          .mockResolvedValue([{ modelId: 'hy4-preview', name: 'Hy4 preview', description: '' }]),
      }),
    )
    deps.readSettledCodeBuddyModels.mockResolvedValue({
      models: [{ modelId: 'hy4-preview', name: 'Hy4 preview' }],
      cacheable: false,
    })

    await handleAgentModelOptions(ctx, params)
    await handleAgentModelOptions(ctx, params)

    expect(deps.createSession).toHaveBeenCalledTimes(2)
  })

  it('同步后的清单写缓存', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue({
      state: 'logged-in',
      accountName: '测试账号',
    })
    deps.resolveCodeBuddyIdentity.mockResolvedValue({
      executable: '/cb',
      nodeExecutable: '/n',
      environment: {},
    })
    deps.createCodeBuddySdkLaunch.mockReturnValue({ path: '/cb', executable: '/n' })
    deps.createSession.mockReturnValue(session())
    deps.readSettledCodeBuddyModels.mockResolvedValue({
      models: [{ modelId: 'hy4std', name: 'Hy4' }],
      cacheable: true,
    })

    const first = await handleAgentModelOptions(ctx, params)
    const second = await handleAgentModelOptions(ctx, params)

    expect(deps.createSession).toHaveBeenCalledTimes(1)
    expect(second.builtinModels).toEqual(first.builtinModels)
  })
})
