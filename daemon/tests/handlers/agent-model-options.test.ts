import { beforeEach, describe, expect, it, vi } from 'vitest'

const deps = vi.hoisted(() => ({
  readCodeBuddyLoginState: vi.fn(),
  resolveCodeBuddyIdentity: vi.fn(),
  createCodeBuddySdkLaunch: vi.fn(),
  getLoginEnvironment: vi.fn(),
  createSession: vi.fn(),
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

import { handleAgentModelOptions } from '../../src/handlers/runtime'
import type { HandlerCtx } from '../../src/rpc'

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
    deps.getLoginEnvironment.mockResolvedValue({})
  })

  it('未登录：不启 CLI，返回 logged-out', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue({ state: 'none', accountName: null })
    deps.resolveCodeBuddyIdentity.mockResolvedValue({ executable: '/cb', nodeExecutable: '/n' })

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
    deps.resolveCodeBuddyIdentity.mockResolvedValue({ executable: '/cb', nodeExecutable: '/n' })
    deps.createCodeBuddySdkLaunch.mockReturnValue({ path: '/cb', executable: '/n' })
    deps.createSession.mockReturnValue(
      session({
        getAvailableModels: vi
          .fn()
          .mockResolvedValue([{ modelId: 'hy4-preview', name: 'CodeBuddy Auto', description: '' }]),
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
    deps.resolveCodeBuddyIdentity.mockResolvedValue({ executable: '/cb', nodeExecutable: '/n' })
    deps.createCodeBuddySdkLaunch.mockReturnValue({ path: '/cb', executable: '/n' })
    deps.createSession.mockReturnValue(session())

    const result = await handleAgentModelOptions(ctx, params)

    expect(result.builtinModels).toMatchObject({
      loggedIn: true,
      status: 'empty',
      items: [],
    })
  })

  it('读取模型列表失败：如实上报 loggedIn=true + status=read-failed', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue({
      state: 'logged-in',
      accountName: '测试账号',
    })
    deps.resolveCodeBuddyIdentity.mockResolvedValue({ executable: '/cb', nodeExecutable: '/n' })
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
})
