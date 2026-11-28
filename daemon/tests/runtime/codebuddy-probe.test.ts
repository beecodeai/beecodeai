import { beforeEach, describe, expect, it, vi } from 'vitest'

const deps = vi.hoisted(() => ({
  resolveCodeBuddyIdentity: vi.fn(),
  createCodeBuddySdkLaunch: vi.fn(),
  createSession: vi.fn(),
}))

vi.mock('../../src/runtime/codebuddy/context', () => ({
  resolveCodeBuddyIdentity: deps.resolveCodeBuddyIdentity,
  createCodeBuddySdkLaunch: deps.createCodeBuddySdkLaunch,
}))
vi.mock('@tencent-ai/agent-sdk', () => ({
  unstable_v2_createSession: deps.createSession,
}))

import { probeEngineLogin } from '../../src/runtime/engine-credentials'

const identity = { executable: '/cb', nodeExecutable: '/n', environment: {} }

describe('probeEngineLogin — CodeBuddy', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    deps.createCodeBuddySdkLaunch.mockReturnValue({ path: '/cb', executable: '/n' })
  })

  it('连接并拿到模型列表即视为可用，结束后关闭会话', async () => {
    deps.resolveCodeBuddyIdentity.mockResolvedValue(identity)
    const close = vi.fn()
    deps.createSession.mockReturnValue({
      connect: vi.fn().mockResolvedValue(undefined),
      getAvailableModels: vi.fn().mockResolvedValue([]),
      close,
    })

    await expect(probeEngineLogin('codebuddy')).resolves.toMatchObject({ ok: true })
    expect(close).toHaveBeenCalled()
  })

  it('认证失败一律映射 LoginExpired', async () => {
    deps.resolveCodeBuddyIdentity.mockResolvedValue(identity)
    deps.createSession.mockReturnValue({
      connect: vi.fn().mockRejectedValue(new Error('Authentication required')),
      getAvailableModels: vi.fn(),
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
    deps.resolveCodeBuddyIdentity.mockResolvedValue(identity)
    deps.createSession.mockReturnValue({
      connect: () => new Promise(() => undefined),
      getAvailableModels: vi.fn(),
      close: vi.fn(),
    })

    await expect(probeEngineLogin('codebuddy', { timeoutMs: 50 })).resolves.toMatchObject({
      ok: false,
      code: 'Timeout',
    })
  })
})
