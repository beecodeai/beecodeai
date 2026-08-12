/**
 * agent-session-starter.ts 单元测试 — openAgentSessionSlot 行为验证
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockListSessions,
  mockGetTask,
  mockGetAgent,
  mockGetRepo,
  mockGetSession,
  mockCreateSession,
  mockBroadcastSessionCreated,
  mockCollectTaskCredentialIds,
  mockMaterializeCredentials,
  mockCollectTaskRepoIds,
  mockEnsureReferencedRepos,
} = vi.hoisted(() => ({
  mockListSessions: vi.fn(() => []),
  mockGetTask: vi.fn(),
  mockGetAgent: vi.fn(),
  mockGetRepo: vi.fn(),
  mockGetSession: vi.fn(),
  mockCreateSession: vi.fn(),
  mockBroadcastSessionCreated: vi.fn(),
  mockCollectTaskCredentialIds: vi.fn(() => []),
  mockMaterializeCredentials: vi.fn(),
  mockCollectTaskRepoIds: vi.fn(() => []),
  mockEnsureReferencedRepos: vi.fn().mockResolvedValue([]),
}))
const mockClaimUnfinishedSession = vi.hoisted(() => vi.fn())

vi.mock('../../src/db/sessions', () => ({
  listSessions: mockListSessions,
  createSession: mockCreateSession,
  claimUnfinishedSession: mockClaimUnfinishedSession,
  getSession: mockGetSession,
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
vi.mock('../../src/services/credential-collection', () => ({
  collectTaskCredentialIds: mockCollectTaskCredentialIds,
}))
vi.mock('../../src/services/credential-materializer', () => ({
  materializeCredentials: mockMaterializeCredentials,
}))
vi.mock('../../src/services/repo-collection', () => ({
  collectTaskRepoIds: mockCollectTaskRepoIds,
}))
vi.mock('../../src/services/referenced-repo-cloner', () => ({
  ensureReferencedRepos: mockEnsureReferencedRepos,
}))
vi.mock('../../src/services/workdir', () => ({
  prepareWorkdir: vi.fn(() => '/tmp/test-workdir'),
  prepareLocalPath: vi.fn(() => ({ workdir: '/tmp/test-local', error: null })),
  prepareWorkdirForAgent: vi.fn().mockResolvedValue([]),
  resolveExistingSubdir: vi.fn((root) => ({ cwd: root, warning: null })),
}))

import {
  openAgentSessionSlot,
  prepareAndStartAgent,
} from '../../src/services/agent-session-starter'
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

describe('openAgentSessionSlot', () => {
  let openRuntime: ReturnType<typeof vi.fn>
  let broadcastCreated: ReturnType<typeof vi.fn>
  let reg: SessionRegistry

  beforeEach(() => {
    openRuntime = vi.fn().mockResolvedValue(undefined)
    broadcastCreated = vi.fn()
    reg = makeRegistry()
    mockListSessions.mockReset()
    mockGetTask.mockReset()
    mockGetAgent.mockReset()
    mockGetRepo.mockReset()
    mockGetSession.mockReset()
    mockCreateSession.mockReset()
    mockClaimUnfinishedSession.mockReset()
    mockBroadcastSessionCreated.mockReset()
    mockCollectTaskCredentialIds.mockReset()
    mockMaterializeCredentials.mockReset()
    mockCollectTaskRepoIds.mockReset()
    mockEnsureReferencedRepos.mockReset()

    mockCollectTaskRepoIds.mockReturnValue([])
    mockEnsureReferencedRepos.mockResolvedValue([])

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
    mockGetSession.mockImplementation((_db, id) => makeSessionRow({ id }))
    mockCreateSession.mockReturnValue(makeSessionRow({ id: 'new-s1' }))
    mockClaimUnfinishedSession.mockImplementation((db, data) => ({
      session: mockCreateSession(db, data),
      created: true,
    }))
  })

  it('DB active session with registry entry → returns session, no extra action', async () => {
    // 注册占位 + attach turnQueue 模拟活跃 session
    reg.registerPlaceholder('s-active')
    reg.attachTurnQueue('s-active', [])

    mockListSessions.mockReturnValue([makeSessionRow({ id: 's-active' })])

    const result = await openAgentSessionSlot(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      openRuntime,
      broadcastCreated,
    )

    expect(result.sessionId).toBe('s-active')
    expect(openRuntime).not.toHaveBeenCalled()
  })

  it('does not open runtime after the session ends during preparation', async () => {
    const openRuntime = vi.fn().mockResolvedValue(undefined)
    mockGetSession.mockReturnValue(makeSessionRow({ ended_at: Date.now() }))

    await prepareAndStartAgent(
      reg,
      'stopped-session',
      '/tmp/test-workdir',
      { ...mockGetRepo(), repo_type: 'test' },
      AGENT_ID,
      openRuntime,
    )

    expect(openRuntime).not.toHaveBeenCalled()
  })

  it('passes first-start Git initialization to Worker and reports its warnings', async () => {
    const onWarnings = ['init failed nonfatally']
    const openRuntime = vi.fn(async (_registry, _sessionId, options) => {
      options?.onWarnings?.(onWarnings)
    })
    const repo = {
      ...mockGetRepo(),
      repo_type: 'git',
      allow_init_script: true,
      init_sh: 'prepare-project',
    }

    const errors = await prepareAndStartAgent(
      reg,
      'first-session',
      '/tmp/test-workdir',
      repo,
      AGENT_ID,
      openRuntime,
    )

    expect(openRuntime).toHaveBeenCalledWith(
      reg,
      'first-session',
      expect.objectContaining({
        initialization: {
          cloneRoot: '/tmp/test-workdir',
          allowInitScript: true,
          dbCommand: 'prepare-project',
        },
        onWarnings: expect.any(Function),
      }),
    )
    expect(errors).toContain('init failed nonfatally')
  })

  it('DB active session without registry entry → opens runtime to recover', async () => {
    mockListSessions.mockReturnValue([makeSessionRow({ id: 's-active' })])

    const result = await openAgentSessionSlot(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      openRuntime,
      broadcastCreated,
    )

    expect(result.sessionId).toBe('s-active')
    expect(openRuntime).toHaveBeenCalledWith(reg, 's-active')
  })

  it('non-abandoned closed session → opens runtime to reopen', async () => {
    mockListSessions.mockReturnValue([
      makeSessionRow({ id: 's-closed', ended_at: 1000, ended_reason: 'closed' }),
    ])

    const result = await openAgentSessionSlot(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      openRuntime,
      broadcastCreated,
    )

    expect(openRuntime).toHaveBeenCalledWith(reg, 's-closed')
    expect(result.sessionId).toBe('s-closed')
  })

  it('reuses the active winner when reopening a closed session loses the DB slot', async () => {
    const closed = makeSessionRow({ id: 's-closed', ended_at: 1000, ended_reason: 'closed' })
    const winner = makeSessionRow({ id: 's-winner' })
    mockListSessions
      .mockReturnValueOnce([closed])
      .mockReturnValueOnce([closed])
      .mockReturnValueOnce([winner, closed])
    openRuntime.mockRejectedValueOnce(new Error('UNIQUE constraint failed'))

    const result = await openAgentSessionSlot(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      openRuntime,
      broadcastCreated,
    )

    expect(result.sessionId).toBe('s-winner')
    expect(openRuntime).toHaveBeenLastCalledWith(reg, 's-winner')
  })

  it('all-abandoned sessions → creates new session', async () => {
    mockListSessions.mockReturnValue([
      makeSessionRow({ id: 's-abandoned', ended_at: 1000, ended_reason: 'abandoned' }),
    ])

    const result = await openAgentSessionSlot(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      openRuntime,
      broadcastCreated,
    )

    // 新建了 session
    expect(mockCreateSession).toHaveBeenCalled()
    expect(result.sessionId).toBe('new-s1')
  })

  it('no session history → creates new session', async () => {
    const result = await openAgentSessionSlot(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      openRuntime,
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

    const result = await openAgentSessionSlot(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      openRuntime,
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

  it('referenced repos are cloned before runtime open in async prepare', async () => {
    // 模拟任务描述里有 repo mention
    mockCollectTaskRepoIds.mockReturnValue(['repo-a', 'repo-b'])

    // 用受控 Promise 控制 clone 完成时机
    let resolveClone!: () => void
    const cloneDone = new Promise<void>((resolve) => {
      resolveClone = resolve
    })
    mockEnsureReferencedRepos.mockImplementation(
      () => cloneDone as Promise<unknown> as Promise<never[]>,
    )

    const result = await openAgentSessionSlot(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      openRuntime,
      broadcastCreated,
    )

    expect(result.sessionId).toBe('new-s1')

    // 等待 async IIFE 启动
    await new Promise((r) => setTimeout(r, 5))

    // clone 已发起但未完成 → runtime 不应被启动
    expect(mockEnsureReferencedRepos).toHaveBeenCalledWith(
      expect.anything(),
      TASK_ID,
      ['repo-a', 'repo-b'],
      'repo1',
    )
    expect(openRuntime).not.toHaveBeenCalled()

    // resolve clone
    resolveClone()
    await new Promise((r) => setTimeout(r, 5))

    // clone 完成后 runtime 应被启动
    expect(openRuntime).toHaveBeenCalled()
  })

  it('referenced repos clone failure does not block runtime open', async () => {
    mockCollectTaskRepoIds.mockReturnValue(['repo-x'])
    mockEnsureReferencedRepos.mockRejectedValue(new Error('clone failed: network error'))

    const result = await openAgentSessionSlot(
      reg,
      {} as never,
      TASK_ID,
      AGENT_ID,
      openRuntime,
      broadcastCreated,
    )

    expect(result.sessionId).toBe('new-s1')

    // 等待 async IIFE 执行完成
    await new Promise((r) => setTimeout(r, 30))

    // clone 失败不阻塞 agent 启动
    expect(openRuntime).toHaveBeenCalled()
  })
})
