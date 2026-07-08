/**
 * shared.ts 核心逻辑测试 — per-session server 创建、canResume 固定 false
 *
 * 通过 mock 底层依赖验证 createOpencodeCompatibleSession /
 * canResumeOpencodeSession 的关键行为。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockCreatePerSessionServer,
  mockClientCreate,
  mockClientSessionCreate,
  mockBuildOpencodeProviderFromEnv,
  mockResolveProviderModelInfo,
} = vi.hoisted(() => ({
  mockCreatePerSessionServer: vi.fn(),
  mockClientCreate: vi.fn(),
  mockClientSessionCreate: vi.fn(),
  mockBuildOpencodeProviderFromEnv: vi.fn(),
  mockResolveProviderModelInfo: vi.fn(),
}))

vi.mock('../../../src/services/opencode-server', () => ({
  createPerSessionServer: mockCreatePerSessionServer,
  buildOpencodeProviderFromEnv: mockBuildOpencodeProviderFromEnv,
}))

vi.mock('@opencode-ai/sdk', () => ({
  createOpencodeClient: (...args: unknown[]) => mockClientCreate(...args),
}))

vi.mock('../../../src/services/model-utils', () => ({
  resolveProviderModelInfo: mockResolveProviderModelInfo,
}))

import type { RuntimeSessionOptions } from '../../../src/runtime/interface'
import {
  canResumeOpencodeSession,
  createOpencodeCompatibleSession,
} from '../../../src/runtime/opencode/shared'

function makeOptions(overrides: Partial<RuntimeSessionOptions> = {}): RuntimeSessionOptions {
  return {
    sessionId: 'test-sid',
    workdir: '/tmp/test',
    agentId: 'agent-1',
    taskId: 'task-1',
    providerEnv: {
      OPENCODE_PROVIDER_ID: 'p1',
      ANTHROPIC_AUTH_TOKEN: 'sk-test',
      ANTHROPIC_MODEL: 'model[1m]',
    },
    input: (async function* () {})(),
    isResume: false,
    ...overrides,
  }
}

describe('canResumeOpencodeSession', () => {
  it('始终返回 false（per-session server 无共享 server 可验证）', async () => {
    const result = await canResumeOpencodeSession('opencode', 'daemon-sid')
    expect(result).toBe(false)
  })

  it('不同 serveCommand 也返回 false', async () => {
    const result = await canResumeOpencodeSession('mimo', 'daemon-sid')
    expect(result).toBe(false)
  })
})

describe('createOpencodeCompatibleSession', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreatePerSessionServer.mockResolvedValue({ url: 'http://127.0.0.1:9999', close: vi.fn() })
    mockBuildOpencodeProviderFromEnv.mockReturnValue({
      providerId: 'p1',
      apiKey: 'sk-test',
      baseURL: 'https://api.test.com',
      modelID: 'model',
      format: 'anthropic',
    })
    mockResolveProviderModelInfo.mockReturnValue({ modelID: 'model', format: 'anthropic' })
    mockClientCreate.mockReturnValue({
      session: { create: mockClientSessionCreate },
    })
  })

  it('透传 serveCommand 给 createPerSessionServer', async () => {
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })

    await createOpencodeCompatibleSession('mimo', makeOptions())
    expect(mockCreatePerSessionServer).toHaveBeenCalledWith('mimo', expect.any(Array))
  })

  it('调用 createPerSessionServer 传入单 provider 配置', async () => {
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })

    await createOpencodeCompatibleSession('opencode', makeOptions())
    expect(mockCreatePerSessionServer).toHaveBeenCalledWith('opencode', [
      {
        providerId: 'p1',
        apiKey: 'sk-test',
        baseURL: 'https://api.test.com',
        modelID: 'model',
        format: 'anthropic',
      },
    ])
  })

  it('新建 session（无 extSessionId）→ 调用 client.session.create', async () => {
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })

    await createOpencodeCompatibleSession('opencode', makeOptions())
    expect(mockClientSessionCreate).toHaveBeenCalledTimes(1)
    expect(mockClientSessionCreate).toHaveBeenCalledWith({
      body: { title: 'BeeCodeAI Session test-sid' },
    })
  })

  it('复用 session（有 extSessionId）→ 不调用 create', async () => {
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })

    await createOpencodeCompatibleSession('opencode', makeOptions({ extSessionId: 'ses_existing' }))
    expect(mockClientSessionCreate).not.toHaveBeenCalled()
  })

  it('返回的 session sessionId 正确', async () => {
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })

    const result = await createOpencodeCompatibleSession('opencode', makeOptions())
    expect(result.sessionId).toBe('test-sid')
  })

  it('透传 agentContext 到 Session 构造', async () => {
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_ctx' } })
    const ctx = {
      agent: { id: 'a1', display_name: 'Test', description: 'Test agent' },
      repo: {
        id: 'r1',
        repo_type: 'git',
        git_url: null,
        branch: 'main',
        description: null,
        subdirectory: null,
        local_path: null,
      },
    }

    const result = await createOpencodeCompatibleSession(
      'opencode',
      makeOptions({ agentContext: ctx }),
    )
    expect(result.sessionId).toBe('test-sid')
  })

  it('无 OPENCODE_PROVIDER_ID → 抛错', async () => {
    await expect(
      createOpencodeCompatibleSession('opencode', makeOptions({ providerEnv: {} })),
    ).rejects.toThrow('Missing OPENCODE_PROVIDER_ID')
  })

  it('buildOpencodeProviderFromEnv 返回 undefined → 抛错', async () => {
    mockBuildOpencodeProviderFromEnv.mockReturnValue(undefined)

    await expect(createOpencodeCompatibleSession('opencode', makeOptions())).rejects.toThrow(
      'Failed to build provider config',
    )
  })

  it('createPerSessionServer 失败 → 抛错', async () => {
    mockCreatePerSessionServer.mockRejectedValue(new Error('Server spawn failed'))

    await expect(createOpencodeCompatibleSession('opencode', makeOptions())).rejects.toThrow(
      'Failed to start per-session',
    )
  })

  it('client 创建失败 → close server 防止泄漏', async () => {
    const mockClose = vi.fn()
    mockCreatePerSessionServer.mockResolvedValue({ url: 'http://127.0.0.1:9999', close: mockClose })
    mockClientCreate.mockImplementation(() => {
      throw new Error('Client creation failed')
    })

    await expect(createOpencodeCompatibleSession('opencode', makeOptions())).rejects.toThrow(
      'Client creation failed',
    )
    expect(mockClose).toHaveBeenCalledTimes(1)
  })

  it('session.create 失败 → close server 防止泄漏', async () => {
    const mockClose = vi.fn()
    mockCreatePerSessionServer.mockResolvedValue({ url: 'http://127.0.0.1:9999', close: mockClose })
    mockClientSessionCreate.mockRejectedValue(new Error('Session create failed'))

    await expect(createOpencodeCompatibleSession('opencode', makeOptions())).rejects.toThrow(
      'Session create failed',
    )
    expect(mockClose).toHaveBeenCalledTimes(1)
  })
})
