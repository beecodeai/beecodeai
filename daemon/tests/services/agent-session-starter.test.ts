/**
 * agent-session-starter.ts 单元测试 — ensureAgentSessionStarted 行为验证
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockListSessions,
  mockGetTask,
  mockGetAgent,
  mockGetRepo,
  mockCreateSession,
  mockBroadcastSessionCreated,
  mockCollectTaskDataSourceIds,
  mockMaterializeDataSources,
} = vi.hoisted(() => ({
  mockListSessions: vi.fn(() => []),
  mockGetTask: vi.fn(),
  mockGetAgent: vi.fn(),
  mockGetRepo: vi.fn(),
  mockCreateSession: vi.fn(),
  mockBroadcastSessionCreated: vi.fn(),
  mockCollectTaskDataSourceIds: vi.fn(() => []),
  mockMaterializeDataSources: vi.fn(),
}))

vi.mock('../../src/db/sessions', () => ({
  listSessions: mockListSessions,
  createSession: mockCreateSession,
  updateSessionWorkdir: vi.fn(),
}))
vi.mock('../../src/db/database', () => ({
  getDatabase: vi.fn(() => ({ __mock: true })),
}))
vi.mock('../../src/db/tasks', () => ({ getTask: mockGetTask }))
vi.mock('../../src/db/agents', () => ({ getAgent: mockGetAgent }))
vi.mock('../../src/db/repos', () => ({ getRepo: mockGetRepo }))
vi.mock('../../src/handlers/broadcast', () => ({
  broadcastSessionCreated: mockBroadcastSessionCreated,
}))
vi.mock('../../src/services/data-source-collection', () => ({
  collectTaskDataSourceIds: mockCollectTaskDataSourceIds,
}))
vi.mock('../../src/services/data-source-materializer', () => ({
  materializeDataSources: mockMaterializeDataSources,
}))
vi.mock('../../src/services/workdir', () => ({
  prepareWorkdir: vi.fn(() => '/tmp/test-workdir'),
  prepareLocalPath: vi.fn(() => ({ workdir: '/tmp/test-local', error: null })),
  prepareWorkdirForAgent: vi.fn().mockResolvedValue([]),
  ensureAgentCwd: vi.fn(() => ({ warning: undefined })),
  resolveSubdir: vi.fn((root) => root),
}))

import { ensureAgentSessionStarted } from '../../src/services/agent-session-starter'
import type { SessionRegistry } from '../../src/session/registry'
import { SessionRegistry as SessionRegistryImpl } from '../../src/session/registry'

function makeRegistry(): SessionRegistry {
  return new SessionRegistryImpl({ idleTimeoutMs: 0 }) as unknown as SessionRegistry
}

const TASK_ID = 'repo1_task1'
const AGENT_ID = 'agent-a'

/** 构造符合 SessionRow 和 Zod schema 的完整 mock session 数据 */
function makeSessionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'mock-session-id',
    task_id: TASK_ID,
    agent_id: AGENT_ID,
    workdir: '/tmp/test-workdir',
    runtime_type: 'claude',
    runtime_session_id: null,
    last_consumed_event_id: 0,
    created_at: Date.now(),
    ended_at: null,
    ended_reason: null,
    ...overrides,
  }
}

describe('ensureAgentSessionStarted', () => {
  let ensureOpen: ReturnType<typeof vi.fn>
  let broadcastCreated: ReturnType<typeof vi.fn>
  let reg: SessionRegistry

  beforeEach(() => {
    ensureOpen = vi.fn().mockResolvedValue(undefined)
    broadcastCreated = vi.fn()
    reg = makeRegistry()
    mockListSessions.mockReset()
    mockGetTask.mockReset()
    mockGetAgent.mockReset()
    mockGetRepo.mockReset()
    mockCreateSession.mockReset()
    mockBroadcastSessionCreated.mockReset()
    mockCollectTaskDataSourceIds.mockReset()
    mockMaterializeDataSources.mockReset()

    mockListSessions.mockReturnValue([])
    mockGetTask.mockReturnValue({
      id: TASK_ID,
      repo_id: 'repo1',
      agent_ids: [AGENT_ID],
      status: 'open',
    })
    mockGetAgent.mockReturnValue({
      id: AGENT_ID,
      runtime_type: 'claude',
      provider_id: '',
    })
    mockGetRepo.mockReturnValue({
      id: 'repo1',
      repo_type: 'git',
      git_url: 'https://github.com/test/repo.git',
      branch: 'main',
      subdirectory: null,
    })
    mockCreateSession.mockReturnValue(makeSessionRow({ id: 'new-s1' }))
  })

  it('DB active session with registry entry → returns session, no extra action', async () => {
    // 注册占位 + attach turnQueue 模拟活跃 session
    reg.registerPlaceholder('s-active')
    reg.attachTurnQueue('s-active', [])

    mockListSessions.mockReturnValue([makeSessionRow({ id: 's-active' })])

    const result = await ensureAgentSessionStarted(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      ensureOpen,
      broadcastCreated,
    )

    expect(result.sessionId).toBe('s-active')
    expect(ensureOpen).not.toHaveBeenCalled()
  })

  it('DB active session without registry entry → calls ensureOpen to recover', async () => {
    mockListSessions.mockReturnValue([makeSessionRow({ id: 's-active' })])

    const result = await ensureAgentSessionStarted(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      ensureOpen,
      broadcastCreated,
    )

    expect(result.sessionId).toBe('s-active')
    expect(ensureOpen).toHaveBeenCalledWith(reg, 's-active')
  })

  it('non-abandoned closed session → calls ensureOpen to reopen', async () => {
    mockListSessions.mockReturnValue([
      makeSessionRow({ id: 's-closed', ended_at: 1000, ended_reason: 'closed' }),
    ])

    const result = await ensureAgentSessionStarted(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      ensureOpen,
      broadcastCreated,
    )

    expect(ensureOpen).toHaveBeenCalledWith(reg, 's-closed')
    expect(result.sessionId).toBe('s-closed')
  })

  it('all-abandoned sessions → creates new session', async () => {
    mockListSessions.mockReturnValue([
      makeSessionRow({ id: 's-abandoned', ended_at: 1000, ended_reason: 'abandoned' }),
    ])

    const result = await ensureAgentSessionStarted(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      ensureOpen,
      broadcastCreated,
    )

    // 新建了 session
    expect(mockCreateSession).toHaveBeenCalled()
    expect(result.sessionId).toBe('new-s1')
  })

  it('no session history → creates new session', async () => {
    const result = await ensureAgentSessionStarted(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      ensureOpen,
      broadcastCreated,
    )

    expect(mockCreateSession).toHaveBeenCalled()
    expect(broadcastCreated).toHaveBeenCalled()
    expect(result.sessionId).toBe('new-s1')
  })

  it('onPrepareErrors callback is invoked with prepare errors (background)', async () => {
    // Mock prepareWorkdirForAgent 返回错误，验证 onPrepareErrors 被异步调用
    const { prepareWorkdirForAgent } = await import('../../src/services/workdir')
    vi.mocked(prepareWorkdirForAgent).mockResolvedValue(['clone failed: disk full'])

    const onPrepareErrors = vi.fn().mockResolvedValue(undefined)

    const result = await ensureAgentSessionStarted(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      ensureOpen,
      broadcastCreated,
      { onPrepareErrors },
    )

    expect(result.sessionId).toBe('new-s1')
    // prepare 在后台 async IIFE 中执行，等待 microtask 完成
    await new Promise((r) => setTimeout(r, 20))

    expect(onPrepareErrors).toHaveBeenCalledWith(
      TASK_ID,
      expect.arrayContaining(['clone failed: disk full']),
    )
  })
})
