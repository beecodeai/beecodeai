import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 退出登录后不能再建内置模型智能体：CLI 的 logout 会写 .logged-out 标记，
 * daemon 的登录判据只读会话文件——这里锁住「logout 返回 true 之后，modelOptions 一定是 logged-out」。
 */
const deps = vi.hoisted(() => ({
  readCodeBuddyLoginState: vi.fn(),
  resolveCodeBuddyIdentity: vi.fn(),
  createCodeBuddySdkLaunch: vi.fn(),
  getLoginEnvironment: vi.fn(),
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

import { handleAgentModelOptions } from '../../src/handlers/runtime'

const ctx = { requestId: 'request-after-logout' } as never

describe('退出登录后的 CodeBuddy 空态', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    deps.getLoginEnvironment.mockResolvedValue({})
  })

  it('logout 写了 .logged-out 标记（读到的就是 none）后，modelOptions 返回 logged-out 且没有模型', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue({ state: 'none', accountName: null })
    deps.resolveCodeBuddyIdentity.mockResolvedValue({ executable: '/cb', nodeExecutable: '/n' })

    const result = await handleAgentModelOptions(ctx, { runtimeType: 'codebuddy', providers: [] })

    expect(result.builtinModels).toMatchObject({
      loggedIn: false,
      status: 'logged-out',
      items: [],
    })
    // 退出后不能残留任何可选的模型值，否则表单还能建出内置模型智能体。
    expect(result.builtinModels.items).toHaveLength(0)
  })
})
