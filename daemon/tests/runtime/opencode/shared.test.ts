/**
 * shared.ts 核心逻辑测试 — per-session server 创建、canResume DB 判断
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockCreatePerSessionServer,
  mockClientCreate,
  mockClientSessionCreate,
  mockBuildOpencodeProviderFromEnv,
  mockResolveProviderModelInfo,
  mockGetDatabase,
  mockGetSession,
} = vi.hoisted(() => ({
  mockCreatePerSessionServer: vi.fn(),
  mockClientCreate: vi.fn(),
  mockClientSessionCreate: vi.fn(),
  mockBuildOpencodeProviderFromEnv: vi.fn(),
  mockResolveProviderModelInfo: vi.fn(),
  mockGetDatabase: vi.fn(() => ({})),
  mockGetSession: vi.fn(),
}))

vi.mock('../../../src/db/database.js', () => ({
  getDatabase: mockGetDatabase,
}))

vi.mock('../../../src/db/sessions.js', () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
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
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('runtime_session_id 非空且 ended_reason 非 abandoned → true', async () => {
    mockGetSession.mockReturnValue({
      runtime_session_id: 'ses_abc',
      ended_reason: null,
    })
    const result = await canResumeOpencodeSession('daemon-sid')
    expect(result).toBe(true)
  })

  it('runtime_session_id 非空且 ended_reason 为 closed → true', async () => {
    mockGetSession.mockReturnValue({
      runtime_session_id: 'ses_abc',
      ended_reason: 'closed',
    })
    const result = await canResumeOpencodeSession('daemon-sid')
    expect(result).toBe(true)
  })

  it('DB 中无 runtime_session_id → false', async () => {
    mockGetSession.mockReturnValue({ runtime_session_id: null })
    const result = await canResumeOpencodeSession('daemon-sid')
    expect(result).toBe(false)
  })

  it('sessionRow 不存在 → false', async () => {
    mockGetSession.mockReturnValue(undefined)
    const result = await canResumeOpencodeSession('daemon-sid')
    expect(result).toBe(false)
  })

  it('ended_reason 为 abandoned → false', async () => {
    mockGetSession.mockReturnValue({
      runtime_session_id: 'ses_abc',
      ended_reason: 'abandoned',
    })
    const result = await canResumeOpencodeSession('daemon-sid')
    expect(result).toBe(false)
  })

  it('DB 异常 → false', async () => {
    mockGetSession.mockImplementation(() => {
      throw new Error('DB error')
    })
    const result = await canResumeOpencodeSession('daemon-sid')
    expect(result).toBe(false)
  })

  it('不启动 server（纯 DB 判断，无副作用）', async () => {
    mockGetSession.mockReturnValue({
      runtime_session_id: 'ses_abc',
      ended_reason: null,
    })
    await canResumeOpencodeSession('daemon-sid')
    expect(mockCreatePerSessionServer).not.toHaveBeenCalled()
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
