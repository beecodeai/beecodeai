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
  mockCreateV2ConfigDir,
  mockCleanupV2ConfigDir,
  mockGetV2AgentName,
  mockBuildSystemPrompt,
} = vi.hoisted(() => ({
  mockCreatePerSessionServer: vi.fn(),
  mockClientCreate: vi.fn(),
  mockClientSessionCreate: vi.fn(),
  mockBuildOpencodeProviderFromEnv: vi.fn(),
  mockResolveProviderModelInfo: vi.fn(),
  mockGetDatabase: vi.fn(() => ({})),
  mockGetSession: vi.fn(),
  mockCreateV2ConfigDir: vi.fn(),
  mockCleanupV2ConfigDir: vi.fn(),
  mockGetV2AgentName: vi.fn(() => 'beecodeai-p1'),
  mockBuildSystemPrompt: vi.fn(() => 'system prompt'),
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
  createV2ConfigDir: (...args: unknown[]) => mockCreateV2ConfigDir(...args),
  cleanupV2ConfigDir: (...args: unknown[]) => mockCleanupV2ConfigDir(...args),
  getV2AgentName: (...args: unknown[]) => mockGetV2AgentName(...args),
}))

vi.mock('@opencode-ai/sdk', () => ({
  createOpencodeClient: (...args: unknown[]) => mockClientCreate(...args),
}))

vi.mock('@opencode-ai/sdk/v2/client', () => ({
  createOpencodeClient: (...args: unknown[]) => mockClientCreate(...args),
}))

vi.mock('../../../src/services/model-utils.js', () => ({
  resolveProviderModelInfo: mockResolveProviderModelInfo,
}))

vi.mock('../../../src/services/system-prompt.js', () => ({
  buildSystemPrompt: (...args: unknown[]) => mockBuildSystemPrompt(...args),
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
  const mockClientV2SessionCreate = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    mockClientV2SessionCreate.mockReset()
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
    mockClientCreate.mockReturnValue({
      session: { create: mockClientSessionCreate },
      v2: {
        session: {
          create: mockClientV2SessionCreate,
          events: vi.fn(() => Promise.resolve({ stream: (async function* () {})() })),
        },
      },
    })
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })
    mockClientV2SessionCreate.mockResolvedValue({ data: { data: { id: 'ses_new' } } })
    mockCreateV2ConfigDir.mockReturnValue('/tmp/mock-config-dir')
  })

  it('透传 serveCommand 给 createPerSessionServer', async () => {
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })
    await createOpencodeCompatibleSession('mimo', makeOptions())
    // mimo 不传 resourceScope
    const callArgs = mockCreatePerSessionServer.mock.calls[0] as unknown[]
    expect(callArgs[0]).toBe('mimo')
    expect(callArgs.length).toBeGreaterThan(2)
    const opts = callArgs[2] as Record<string, unknown> | undefined
    expect(opts?.onSpawn).toBeUndefined()
  })

  it('新建 session（无 extSessionId）→ 调用 v2.session.create（opencode V2 路径）', async () => {
    await createOpencodeCompatibleSession('opencode', makeOptions())
    expect(mockClientV2SessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: expect.any(String),
        model: { id: 'model', providerID: 'p1' },
        location: { directory: expect.any(String) },
      }),
    )
  })

  it('opencode 不复用 extSessionId（V2 暂不支持）', async () => {
    await createOpencodeCompatibleSession('opencode', makeOptions({ extSessionId: 'ses_existing' }))
    // V2 路径忽略 extSessionId，始终走 v2.session.create
    expect(mockClientV2SessionCreate).toHaveBeenCalled()
  })

  it('无 OPENCODE_PROVIDER_ID → 抛错', async () => {
    await expect(
      createOpencodeCompatibleSession('opencode', makeOptions({ providerEnv: {} })),
    ).rejects.toThrow('Missing OPENCODE_PROVIDER_ID')
  })

  it('server 启动失败 → 抛错', async () => {
    mockCreatePerSessionServer.mockRejectedValue(new Error('fail'))
    await expect(createOpencodeCompatibleSession('opencode', makeOptions())).rejects.toThrow(
      'Failed to start "opencode" server',
    )
  })

  it('session.create 失败 → close server', async () => {
    const mockClose = vi.fn()
    mockCreatePerSessionServer.mockResolvedValue({
      url: 'http://127.0.0.1:9999',
      close: mockClose,
    })
    mockClientV2SessionCreate.mockRejectedValue(new Error('create failed'))
    await expect(createOpencodeCompatibleSession('opencode', makeOptions())).rejects.toThrow(
      'create failed',
    )
    expect(mockClose).toHaveBeenCalledTimes(1)
  })

  it('返回 session 的 sessionId 正确', async () => {
    const result = await createOpencodeCompatibleSession('opencode', makeOptions())
    expect(result.sessionId).toBe('test-sid')
  })

  it('resourceScope 存在 → 传 onSpawn 回调给 factory（attach 内聚到 spawn 后）', async () => {
    const mockAttachPid = vi.fn().mockResolvedValue(undefined)
    const resourceScope: RuntimeResourceScope = {
      sessionId: 'test-sid',
      attachPid: mockAttachPid,
      stats: async () => ({ cpuUsageUsec: 0, memoryBytes: 0, pidsCurrent: 0 }),
      kill: async () => {},
      close: async () => {},
      isAlive: async () => true,
    }

    mockCreatePerSessionServer.mockResolvedValue({
      url: 'http://127.0.0.1:9999',
      pid: 54321,
      close: vi.fn(),
    })
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })

    await createOpencodeCompatibleSession('opencode', makeOptions({ resourceScope }))

    // factory 被调用时传了 onSpawn 选项
    const factoryCall = mockCreatePerSessionServer.mock.calls[0]
    const factoryOptions = factoryCall[2] as
      | { onSpawn?: (pid: number) => Promise<void> }
      | undefined
    expect(factoryOptions).toBeDefined()
    expect(factoryOptions!.onSpawn).toBeDefined()
    expect(typeof factoryOptions!.onSpawn).toBe('function')

    // 手动调用 onSpawn 验证它调用 scope.attachPid
    await factoryOptions!.onSpawn!(54321)
    expect(mockAttachPid).toHaveBeenCalledWith(54321)
  })
})
