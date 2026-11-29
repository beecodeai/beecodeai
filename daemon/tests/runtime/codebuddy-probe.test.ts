import { beforeEach, describe, expect, it, vi } from 'vitest'

const deps = vi.hoisted(() => ({
  resolveCodeBuddyIdentity: vi.fn(),
  createCodeBuddySdkLaunch: vi.fn(),
  readCodeBuddyLoginState: vi.fn(),
  createSession: vi.fn(),
}))

vi.mock('../../src/runtime/codebuddy/context', () => ({
  resolveCodeBuddyIdentity: deps.resolveCodeBuddyIdentity,
  createCodeBuddySdkLaunch: deps.createCodeBuddySdkLaunch,
}))
vi.mock('../../src/runtime/codebuddy/login-state', () => ({
  readCodeBuddyLoginState: deps.readCodeBuddyLoginState,
}))
vi.mock('@tencent-ai/agent-sdk', () => ({
  unstable_v2_createSession: deps.createSession,
}))

import { probeEngineLogin } from '../../src/runtime/engine-credentials'

const identity = { executable: '/cb', nodeExecutable: '/n', environment: {} }
const loggedIn = { state: 'logged-in', accountName: '测试账号' }
const loggedOut = { state: 'none', accountName: null }

describe('probeEngineLogin — CodeBuddy', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    deps.createCodeBuddySdkLaunch.mockReturnValue({ path: '/cb', executable: '/n' })
    deps.resolveCodeBuddyIdentity.mockResolvedValue(identity)
  })

  it('已登录：起会话成功即视为可用，结束后关闭', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue(loggedIn)
    const close = vi.fn()
    deps.createSession.mockReturnValue({ connect: vi.fn().mockResolvedValue(undefined), close })

    await expect(probeEngineLogin('codebuddy')).resolves.toMatchObject({ ok: true })
    expect(close).toHaveBeenCalled()
  })

  it('未登录：直接 LoginExpired，不启 CLI', async () => {
    // 实测：CLI 在未登录时也能连上并返回静态模型列表，所以不能拿它当登录判据。
    deps.readCodeBuddyLoginState.mockResolvedValue(loggedOut)

    await expect(probeEngineLogin('codebuddy')).resolves.toMatchObject({
      ok: false,
      code: 'LoginExpired',
    })
    expect(deps.createSession).not.toHaveBeenCalled()
  })

  it('认证失败映射 LoginExpired', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue(loggedIn)
    deps.createSession.mockReturnValue({
      connect: vi.fn().mockRejectedValue(new Error('Authentication required')),
      close: vi.fn(),
    })

    await expect(probeEngineLogin('codebuddy')).resolves.toMatchObject({
      ok: false,
      code: 'LoginExpired',
    })
  })

  it('未安装（identity 为空）映射 AuthFailed', async () => {
    deps.resolveCodeBuddyIdentity.mockResolvedValue(undefined)

    await expect(probeEngineLogin('codebuddy')).resolves.toMatchObject({
      ok: false,
      code: 'AuthFailed',
    })
  })

  it('超时映射 Timeout', async () => {
    deps.readCodeBuddyLoginState.mockResolvedValue(loggedIn)
    deps.createSession.mockReturnValue({
      connect: () => new Promise(() => undefined),
      close: vi.fn(),
    })

    await expect(probeEngineLogin('codebuddy', { timeoutMs: 50 })).resolves.toMatchObject({
      ok: false,
      code: 'Timeout',
    })
  })
})
