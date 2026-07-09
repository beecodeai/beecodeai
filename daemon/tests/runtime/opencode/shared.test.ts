/**
 * shared.ts 核心逻辑测试 — per-session server 创建、canResume temp server 验证
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockCreatePerSessionServer,
  mockClientCreate,
  mockClientSessionCreate,
  mockClientSessionGet,
  mockBuildOpencodeProviderFromEnv,
  mockResolveProviderModelInfo,
  mockGetDatabase,
  mockGetSession,
  mockGetAgent,
  mockGetModelProvider,
} = vi.hoisted(() => ({
  mockCreatePerSessionServer: vi.fn(),
  mockClientCreate: vi.fn(),
  mockClientSessionCreate: vi.fn(),
  mockClientSessionGet: vi.fn(),
  mockBuildOpencodeProviderFromEnv: vi.fn(),
  mockResolveProviderModelInfo: vi.fn(),
  mockGetDatabase: vi.fn(() => ({})),
  mockGetSession: vi.fn(),
  mockGetAgent: vi.fn(),
  mockGetModelProvider: vi.fn(),
}))

vi.mock('../../../src/db/database.js', () => ({
  getDatabase: mockGetDatabase,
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
  buildOpencodeProviderFromEnv: (...args: unknown[]) => mockBuildOpencodeProviderFromEnv(...args),
}))

vi.mock('@opencode-ai/sdk', () => ({
  createOpencodeClient: (...args: unknown[]) => mockClientCreate(...args),
}))

vi.mock('../../../src/services/model-utils.js', () => ({
  resolveProviderModelInfo: mockResolveProviderModelInfo,
}))

import type { RuntimeResourceScope } from '../../../src/resources/interface'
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

// ─── canResumeOpencodeSession ──────────────────────────────────────

describe('canResumeOpencodeSession', () => {
  const mockClose = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mockGetSession.mockReturnValue({
      runtime_session_id: 'ses_abc',
      agent_id: 'agent-1',
      workdir: '/tmp/work',
    })
    mockGetAgent.mockReturnValue({ provider_id: 'p1' })
    mockGetModelProvider.mockReturnValue({
      env: { ANTHROPIC_AUTH_TOKEN: 'sk', ANTHROPIC_MODEL: 'model' },
    })
    mockBuildOpencodeProviderFromEnv.mockReturnValue({
      providerId: 'p1',
      apiKey: 'sk',
      baseURL: 'https://api.test.com',
      modelID: 'model',
      format: 'anthropic',
    })
    mockCreatePerSessionServer.mockResolvedValue({ url: 'http://127.0.0.1:9999', close: mockClose })
    mockClientCreate.mockReturnValue({ session: { get: mockClientSessionGet } })
    mockClientSessionGet.mockResolvedValue({ data: { id: 'ses_abc' } })
  })

  it('session 存在 → 启动 temp server, 验证后 close, 返回 true', async () => {
    const result = await canResumeOpencodeSession('opencode', 'daemon-sid')
    expect(result).toBe(true)
    expect(mockCreatePerSessionServer).toHaveBeenCalledTimes(1)
    expect(mockCreatePerSessionServer).toHaveBeenCalledWith('opencode', expect.any(Array))
    expect(mockClose).toHaveBeenCalledTimes(1)
  })

  it('透传 serveCommand', async () => {
    await canResumeOpencodeSession('mimo', 'daemon-sid')
    expect(mockCreatePerSessionServer).toHaveBeenCalledWith('mimo', expect.any(Array))
  })

  it('DB 中无 runtime_session_id → false（不启动 server）', async () => {
    mockGetSession.mockReturnValue({ runtime_session_id: null })
    const result = await canResumeOpencodeSession('opencode', 'daemon-sid')
    expect(result).toBe(false)
    expect(mockCreatePerSessionServer).not.toHaveBeenCalled()
  })

  it('agent 无 provider_id → false', async () => {
    mockGetAgent.mockReturnValue({ provider_id: null })
    const result = await canResumeOpencodeSession('opencode', 'daemon-sid')
    expect(result).toBe(false)
  })

  it('server.get 抛错 → false 且 server.close 调用了', async () => {
    mockClientSessionGet.mockRejectedValue(new Error('Not Found'))
    const result = await canResumeOpencodeSession('opencode', 'daemon-sid')
    expect(result).toBe(false)
    expect(mockClose).toHaveBeenCalledTimes(1)
  })

  it('server 启动失败 → false', async () => {
    mockCreatePerSessionServer.mockRejectedValue(new Error('Spawn failed'))
    const result = await canResumeOpencodeSession('opencode', 'daemon-sid')
    expect(result).toBe(false)
  })
})

// ─── createOpencodeCompatibleSession ────────────────────────────────

describe('createOpencodeCompatibleSession', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCreatePerSessionServer.mockResolvedValue({
      url: 'http://127.0.0.1:9999',
      close: vi.fn(),
    })
    mockBuildOpencodeProviderFromEnv.mockReturnValue({
      providerId: 'p1',
      apiKey: 'sk-test',
      baseURL: 'https://api.test.com',
      modelID: 'model',
      format: 'anthropic',
    })
    mockResolveProviderModelInfo.mockReturnValue({ modelID: 'model', format: 'anthropic' })
    mockClientCreate.mockReturnValue({ session: { create: mockClientSessionCreate } })
  })

  it('透传 serveCommand 给 createPerSessionServer', async () => {
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })
    await createOpencodeCompatibleSession('mimo', makeOptions())
    expect(mockCreatePerSessionServer).toHaveBeenCalledWith('mimo', expect.any(Array))
  })

  it('新建 session（无 extSessionId）→ 调用 client.session.create', async () => {
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })
    await createOpencodeCompatibleSession('opencode', makeOptions())
    expect(mockClientSessionCreate).toHaveBeenCalledWith({
      body: { title: 'BeeCodeAI Session test-sid' },
    })
  })

  it('复用 session（有 extSessionId）→ 不调用 create', async () => {
    await createOpencodeCompatibleSession('opencode', makeOptions({ extSessionId: 'ses_existing' }))
    expect(mockClientSessionCreate).not.toHaveBeenCalled()
  })

  it('无 OPENCODE_PROVIDER_ID → 抛错', async () => {
    await expect(
      createOpencodeCompatibleSession('opencode', makeOptions({ providerEnv: {} })),
    ).rejects.toThrow('Missing OPENCODE_PROVIDER_ID')
  })

  it('server 启动失败 → 抛错', async () => {
    mockCreatePerSessionServer.mockRejectedValue(new Error('fail'))
    await expect(createOpencodeCompatibleSession('opencode', makeOptions())).rejects.toThrow(
      'Failed to start per-session',
    )
  })

  it('session.create 失败 → close server', async () => {
    const mockClose = vi.fn()
    mockCreatePerSessionServer.mockResolvedValue({
      url: 'http://127.0.0.1:9999',
      close: mockClose,
    })
    mockClientSessionCreate.mockRejectedValue(new Error('create failed'))
    await expect(createOpencodeCompatibleSession('opencode', makeOptions())).rejects.toThrow(
      'create failed',
    )
    expect(mockClose).toHaveBeenCalledTimes(1)
  })

  it('返回 session 的 sessionId 正确', async () => {
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })
    const result = await createOpencodeCompatibleSession('opencode', makeOptions())
    expect(result.sessionId).toBe('test-sid')
  })

  it('server 有 pid 且 resourceScope 存在 → 调用 attachPid', async () => {
    const mockClose = vi.fn()
    const mockAttachPid = vi.fn().mockResolvedValue(undefined)
    const resourceScope: RuntimeResourceScope = {
      sessionId: 'test-sid',
      attachPid: mockAttachPid,
      stats: async () => makeStats(),
      kill: async () => {},
      close: async () => {},
      isAlive: async () => true,
    }

    mockCreatePerSessionServer.mockResolvedValue({
      url: 'http://127.0.0.1:9999',
      pid: 54321,
      close: mockClose,
    })
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })

    await createOpencodeCompatibleSession('opencode', makeOptions({ resourceScope }))
    expect(mockAttachPid).toHaveBeenCalledTimes(1)
    expect(mockAttachPid).toHaveBeenCalledWith(54321)
  })

  it('attachPid 失败 → server.close() + 抛错 (fail-closed)', async () => {
    const mockClose = vi.fn()
    const attachError = new Error('EACCES cgroup.procs')
    const mockAttachPid = vi.fn().mockRejectedValue(attachError)
    const resourceScope: RuntimeResourceScope = {
      sessionId: 'test-sid',
      attachPid: mockAttachPid,
      stats: async () => makeStats(),
      kill: async () => {},
      close: async () => {},
      isAlive: async () => true,
    }

    mockCreatePerSessionServer.mockResolvedValue({
      url: 'http://127.0.0.1:9999',
      pid: 54321,
      close: mockClose,
    })
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })

    await expect(
      createOpencodeCompatibleSession('opencode', makeOptions({ resourceScope })),
    ).rejects.toThrow('Failed to attach server PID 54321')

    expect(mockClose).toHaveBeenCalledTimes(1)
  })

  it('server 无 pid + resourceScope → close server + 抛错 (fail-closed)', async () => {
    const mockClose = vi.fn()
    const mockAttachPid = vi.fn()
    const resourceScope: RuntimeResourceScope = {
      sessionId: 'test-sid',
      attachPid: mockAttachPid,
      stats: async () => makeStats(),
      kill: async () => {},
      close: async () => {},
      isAlive: async () => true,
    }

    // server has no pid
    mockCreatePerSessionServer.mockResolvedValue({
      url: 'http://127.0.0.1:9999',
      close: mockClose,
    })
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })

    await expect(
      createOpencodeCompatibleSession('opencode', makeOptions({ resourceScope })),
    ).rejects.toThrow('PID missing')

    expect(mockClose).toHaveBeenCalledTimes(1)
    expect(mockAttachPid).not.toHaveBeenCalled()
  })
})
