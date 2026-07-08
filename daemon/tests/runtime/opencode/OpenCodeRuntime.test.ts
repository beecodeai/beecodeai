/**
 * OpenCodeRuntime 单元测试 — canResume
 *
 * canResume 通过临时 per-session server 验证 OpenCode session 是否存在。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockCreatePerSessionServer, mockGetSession, mockGetAgent, mockGetModelProvider } =
  vi.hoisted(() => ({
    mockCreatePerSessionServer: vi.fn(),
    mockGetSession: vi.fn(),
    mockGetAgent: vi.fn(),
    mockGetModelProvider: vi.fn(),
  }))

vi.mock('../../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({})),
}))

vi.mock('../../../src/db/sessions.js', () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
}))

vi.mock('../../../src/db/agents.js', () => ({
  getAgent: (...args: unknown[]) => mockGetAgent(...args),
}))

vi.mock('../../../src/db/model-providers.js', () => ({
  getModelProvider: (...args: unknown[]) => mockGetModelProvider(...args),
}))

vi.mock('../../../src/services/opencode-server.js', () => ({
  createPerSessionServer: (...args: unknown[]) => mockCreatePerSessionServer(...args),
  buildOpencodeProviderFromEnv: vi.fn((id: string, env: Record<string, string>) => {
    if (!env.ANTHROPIC_AUTH_TOKEN || !env.ANTHROPIC_MODEL) return undefined
    return {
      providerId: id,
      apiKey: env.ANTHROPIC_AUTH_TOKEN,
      baseURL: env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
      modelID: env.ANTHROPIC_MODEL,
      format: 'anthropic' as const,
    }
  }),
}))

vi.mock('@opencode-ai/sdk', () => ({
  createOpencodeClient: vi.fn(() => ({ session: { get: vi.fn() } })),
}))

import { OpenCodeRuntime } from '../../../src/runtime/opencode/OpenCodeRuntime'

describe('OpenCodeRuntime.canResume', () => {
  const mockClose = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    // 默认 setup：session 存在，有 provider，temp server 成功
    mockGetSession.mockReturnValue({
      runtime_session_id: 'ses_abc',
      agent_id: 'agent-1',
      workdir: '/tmp/work',
    })
    mockGetAgent.mockReturnValue({
      provider_id: 'p1',
    })
    mockGetModelProvider.mockReturnValue({
      env: {
        ANTHROPIC_AUTH_TOKEN: 'sk-test',
        ANTHROPIC_MODEL: 'claude-model',
      },
    })
    mockCreatePerSessionServer.mockResolvedValue({
      url: 'http://127.0.0.1:9999',
      close: mockClose,
    })
  })

  it('session 存在且 server 验证通过 → true', async () => {
    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(true)
    expect(mockCreatePerSessionServer).toHaveBeenCalledTimes(1)
    expect(mockClose).toHaveBeenCalledTimes(1) // temp server 必须关闭
  })

  it('DB 中无 runtime_session_id → false（不启动 server）', async () => {
    mockGetSession.mockReturnValue({ runtime_session_id: null, agent_id: 'agent-1' })
    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(false)
    expect(mockCreatePerSessionServer).not.toHaveBeenCalled()
  })

  it('agent 无 provider_id → false', async () => {
    mockGetAgent.mockReturnValue({ provider_id: null })
    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(false)
  })

  it('buildOpencodeProviderFromEnv 返回 undefined → false', async () => {
    mockGetModelProvider.mockReturnValue({ env: {} })
    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(false)
  })

  it('server 启动失败 → false', async () => {
    mockCreatePerSessionServer.mockRejectedValue(new Error('Spawn failed'))
    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(false)
  })
})
