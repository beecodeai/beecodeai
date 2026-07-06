/**
 * shared.ts 核心逻辑测试 — serveCommand 透传、session 创建/复用
 *
 * 通过 mock 底层依赖验证 createOpencodeCompatibleSession /
 * canResumeOpencodeSession 的关键行为。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'

const {
  mockGetOpencodeServerUrl,
  mockClientCreate,
  mockClientGet,
  mockClientSessionCreate,
  mockGetDatabase,
  mockGetSession,
  mockResolveProviderModelInfo,
} = vi.hoisted(() => ({
  mockGetOpencodeServerUrl: vi.fn(),
  mockClientCreate: vi.fn(),
  mockClientGet: vi.fn(),
  mockClientSessionCreate: vi.fn(),
  mockGetDatabase: vi.fn(),
  mockGetSession: vi.fn(),
  mockResolveProviderModelInfo: vi.fn(),
}))

vi.mock('../../../src/services/opencode-server', () => ({
  getOpencodeServerUrl: mockGetOpencodeServerUrl,
}))

vi.mock('@opencode-ai/sdk', () => ({
  createOpencodeClient: (...args: unknown[]) => mockClientCreate(...args),
}))

vi.mock('../../../src/db/database', () => ({
  getDatabase: () => mockGetDatabase(),
}))

vi.mock('../../../src/db/sessions', () => ({
  getSession: mockGetSession,
}))

vi.mock('../../../src/services/model-utils', () => ({
  resolveProviderModelInfo: mockResolveProviderModelInfo,
}))

import {
  canResumeOpencodeSession,
  createOpencodeCompatibleSession,
} from '../../../src/runtime/opencode/shared'
import type { RuntimeSessionOptions } from '../../../src/runtime/interface'

function makeOptions(
  overrides: Partial<RuntimeSessionOptions> = {},
): RuntimeSessionOptions {
  return {
    sessionId: 'test-sid',
    workdir: '/tmp/test',
    agentId: 'agent-1',
    taskId: 'task-1',
    providerEnv: { OPENCODE_PROVIDER_ID: 'p1' },
    input: (async function* () {})(),
    isResume: false,
    ...overrides,
  }
}

describe('canResumeOpencodeSession', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetOpencodeServerUrl.mockResolvedValue('http://127.0.0.1:9999')
    mockClientCreate.mockReturnValue({ session: { get: mockClientGet } })
  })

  it('透传 serveCommand 给 getOpencodeServerUrl', async () => {
    mockGetDatabase.mockReturnValue({})
    mockGetSession.mockReturnValue({ runtime_session_id: 'ses_123' })
    mockClientGet.mockRejectedValue(new Error('not found'))

    await canResumeOpencodeSession('mimo', 'daemon-sid')
    expect(mockGetOpencodeServerUrl).toHaveBeenCalledWith('mimo')
  })

  it('无 runtime_session_id → 返回 false', async () => {
    mockGetDatabase.mockReturnValue({})
    mockGetSession.mockReturnValue(null)

    const result = await canResumeOpencodeSession('opencode', 'daemon-sid')
    expect(result).toBe(false)
  })

  it('server API 抛错 → 返回 false', async () => {
    mockGetDatabase.mockReturnValue({})
    mockGetSession.mockReturnValue({ runtime_session_id: 'ses_123' })
    mockClientGet.mockRejectedValue(new Error('not found'))

    const result = await canResumeOpencodeSession('opencode', 'daemon-sid')
    expect(result).toBe(false)
  })

  it('server API 成功 → 返回 true', async () => {
    mockGetDatabase.mockReturnValue({})
    mockGetSession.mockReturnValue({ runtime_session_id: 'ses_456' })
    mockClientGet.mockResolvedValue({ data: { id: 'ses_456' } })

    const result = await canResumeOpencodeSession('opencode', 'daemon-sid')
    expect(result).toBe(true)
  })
})

describe('createOpencodeCompatibleSession', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetOpencodeServerUrl.mockResolvedValue('http://127.0.0.1:9999')
    mockResolveProviderModelInfo.mockReturnValue({ modelID: 'm1', format: 'anthropic' })
    mockClientCreate.mockReturnValue({
      session: { create: mockClientSessionCreate },
    })
  })

  it('透传 serveCommand 给 getOpencodeServerUrl', async () => {
    mockClientSessionCreate.mockResolvedValue({ data: { id: 'ses_new' } })

    await createOpencodeCompatibleSession('mimo', makeOptions())
    expect(mockGetOpencodeServerUrl).toHaveBeenCalledWith('mimo')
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

    await createOpencodeCompatibleSession(
      'opencode',
      makeOptions({ extSessionId: 'ses_existing' }),
    )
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
})
