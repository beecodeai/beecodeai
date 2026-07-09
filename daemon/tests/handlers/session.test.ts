import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

// Mock SDK session functions
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  getSessionMessages: vi.fn(),
  listSubagents: vi.fn(),
  getSubagentMessages: vi.fn(),
}))

// Mock database
const mockDb = {}
vi.mock('../../src/db/database', () => ({
  getDatabase: vi.fn(() => mockDb),
}))

// Mock sessions db operations
vi.mock('../../src/db/sessions', () => ({
  listSessions: vi.fn(),
  getSession: vi.fn(),
  closeSession: vi.fn(),
  abandonSession: vi.fn(),
  updateEndedReason: vi.fn(),
}))

// Mock broadcast
vi.mock('../../src/handlers/broadcast', () => ({
  broadcastSessionUpdated: vi.fn(),
}))

// Mock callback factory
vi.mock('../../src/callback-factory', () => ({
  createCanUseToolBridge: vi.fn(),
  createOnElicitationBridge: vi.fn(),
  staticResolver: vi.fn(() => () => null),
}))

// Mock subagent injector
vi.mock('../../src/session/subagent-injector', () => ({
  injectSubagentMessages: vi.fn((_, messages) => messages),
}))

// Mock session-lifecycle ensureSessionOpen (用于 getMessages 容错重启)
vi.mock('../../src/services/session-lifecycle', () => ({
  ensureSessionOpen: vi.fn().mockResolvedValue(undefined),
}))

// Mock session-status helpers
vi.mock('../../src/services/session-status', () => ({
  deriveSessionStatus: vi.fn(),
  toSessionRowOut: vi.fn(),
}))

import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk'
import {
  abandonSession,
  closeSession,
  getSession,
  listSessions,
  updateEndedReason,
} from '../../src/db/sessions'
import { broadcastSessionUpdated } from '../../src/handlers/broadcast'
import { ensureSessionOpen } from '../../src/services/session-lifecycle'
import { deriveSessionStatus, toSessionRowOut } from '../../src/services/session-status'

// Import handlers after mocks are set up
const {
  handleSessionList,
  handleSessionGet,
  handleSessionGetMessages,
  handleSessionInterrupt,
  handleSessionClose,
  handleSessionAbandon,
  handleSessionGetContextUsage,
} = await import('../../src/handlers/session.js')

/** Build a mock registry entry (what registry.get() returns for an active session). */
function createMockRegistryEntry(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 's1',
    status: 'idle',
    ...overrides,
  }
}

function createMockContext(): HandlerCtx {
  const registry = {
    callbacks: {
      resolve: vi.fn(),
      register: vi.fn(),
      createCanUseToolBridge: vi.fn(),
      createOnElicitationBridge: vi.fn(),
    },
    openSession: vi.fn(),
    sendPrompt: vi.fn(),
    interrupt: vi.fn(),
    close: vi.fn(),
    get: vi.fn(),
    touch: vi.fn(),
  } as unknown as SessionRegistry

  return { registry, requestId: 'test-request-id' }
}

beforeEach(() => {
  vi.clearAllMocks()
})

// Helper to create a complete session object (DB row shape — no status/opened)
function createFakeSession(overrides: Record<string, unknown> = {}) {
  return {
    id: 's1',
    task_id: 'i1',
    agent_id: 'a1',
    workdir: '/tmp/workdir',
    last_consumed_event_id: 0,
    created_at: Date.now(),
    ended_at: null,
    ...overrides,
  }
}

/** Helper to wire up toSessionRowOut mock for a given session. */
function mockToSessionRowOut(
  session: Record<string, unknown>,
  outFields: Record<string, unknown> = {},
) {
  const base = {
    id: session.id,
    task_id: session.task_id,
    agent_id: session.agent_id,
    workdir: session.workdir,
    status: 'idle',
    created_at: session.created_at,
    ended_at: session.ended_at ?? null,
    ...outFields,
  }
  vi.mocked(toSessionRowOut).mockReturnValue(base as never)
  vi.mocked(deriveSessionStatus).mockReturnValue((outFields.status as string) ?? ('idle' as never))
  return base
}

// ─── handleSessionList ────────────────────────────────────────────

describe('handleSessionList', () => {
  it('should call listSessions and return results with derived status', async () => {
    const ctx = createMockContext()
    const s1 = createFakeSession({ id: 's1' })
    const s2 = createFakeSession({ id: 's2', ended_at: Date.now() })
    ;(listSessions as ReturnType<typeof vi.fn>).mockReturnValue([s1, s2])
    // deriveSessionStatus returns a value per session
    vi.mocked(deriveSessionStatus)
      .mockReturnValueOnce('idle' as never)
      .mockReturnValueOnce('ended' as never)
    vi.mocked(toSessionRowOut)
      .mockReturnValueOnce({ ...s1, status: 'idle' } as never)
      .mockReturnValueOnce({ ...s2, status: 'ended' } as never)

    const r = await handleSessionList(ctx, {})

    expect(listSessions).toHaveBeenCalledWith(mockDb, { taskId: undefined, agentId: undefined })
    expect(r).toHaveLength(2)
    expect(r[0]).toHaveProperty('id', 's1')
    expect(r[1]).toHaveProperty('id', 's2')
  })

  it('should pass filters to listSessions', async () => {
    const ctx = createMockContext()
    ;(listSessions as ReturnType<typeof vi.fn>).mockReturnValue([])
    vi.mocked(deriveSessionStatus).mockReturnValue('idle' as never)

    await handleSessionList(ctx, { task_id: 'i1', agent_id: 'a1' })

    expect(listSessions).toHaveBeenCalledWith(mockDb, {
      taskId: 'i1',
      agentId: 'a1',
    })
  })

  it('should filter by derived status', async () => {
    const ctx = createMockContext()
    const s1 = createFakeSession({ id: 's1' })
    const s2 = createFakeSession({ id: 's2' })
    ;(listSessions as ReturnType<typeof vi.fn>).mockReturnValue([s1, s2])
    // s1 is idle, s2 is ended
    vi.mocked(deriveSessionStatus)
      .mockReturnValueOnce('idle' as never)
      .mockReturnValueOnce('ended' as never)
    vi.mocked(toSessionRowOut).mockReturnValueOnce({ ...s1, status: 'idle' } as never)
    // s2 is filtered out — toSessionRowOut is never called for it

    const r = await handleSessionList(ctx, { status: 'idle' })

    expect(r).toHaveLength(1)
    expect(r[0]).toHaveProperty('id', 's1')
  })

  it('should reject invalid status with InvalidParams', async () => {
    const ctx = createMockContext()
    await expect(handleSessionList(ctx, { status: 'invalid' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
    expect(listSessions).not.toHaveBeenCalled()
  })
})

// ─── handleSessionGet ──────────────────────────────────────────────

describe('handleSessionGet', () => {
  it('should send error when id is missing', async () => {
    const ctx = createMockContext()

    await expect(handleSessionGet(ctx, {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
    expect(getSession).not.toHaveBeenCalled()
  })

  it('should return session with derived status when found', async () => {
    const ctx = createMockContext()
    const fakeSession = createFakeSession()
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    mockToSessionRowOut(fakeSession, { status: 'idle' })

    const r = await handleSessionGet(ctx, { id: 's1' })

    expect(getSession).toHaveBeenCalledWith(mockDb, 's1')
    expect(toSessionRowOut).toHaveBeenCalledWith(ctx.registry, fakeSession)
    expect(r).toHaveProperty('id', 's1')
    expect(r).toHaveProperty('status', 'idle')
  })

  it('should throw SessionNotFound when session not found', async () => {
    const ctx = createMockContext()
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(undefined)

    await expect(handleSessionGet(ctx, { id: 'nonexistent' })).rejects.toMatchObject({
      code: 'SessionNotFound',
    })
  })
})

// ─── handleSessionGetMessages ─────────────────────────────────────

describe('handleSessionGetMessages', () => {
  it('should send error when session_id is missing', async () => {
    const ctx = createMockContext()

    await expect(handleSessionGetMessages(ctx, {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
    expect(getSessionMessages).not.toHaveBeenCalled()
  })

  it('should throw SessionNotFound when session not found', async () => {
    const ctx = createMockContext()
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(undefined)

    await expect(handleSessionGetMessages(ctx, { session_id: 's1' })).rejects.toMatchObject({
      code: 'SessionNotFound',
    })
  })

  it('should return messages envelope', async () => {
    const ctx = createMockContext()
    const fakeSession = createFakeSession()
    const fakeMessages = [{ role: 'user', content: 'hi' }]
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    ;(ctx.registry.get as ReturnType<typeof vi.fn>).mockReturnValue(createMockRegistryEntry())
    ;(getSessionMessages as ReturnType<typeof vi.fn>).mockResolvedValue(fakeMessages)

    const r = await handleSessionGetMessages(ctx, { session_id: 's1' })

    expect(getSessionMessages).toHaveBeenCalledWith('s1', {
      dir: '/tmp/workdir',
      limit: undefined,
      offset: undefined,
      includeSystemMessages: undefined,
    })
    expect(r).toHaveProperty('messages')
  })

  it('should pass all optional parameters', async () => {
    const ctx = createMockContext()
    const fakeSession = createFakeSession()
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    ;(ctx.registry.get as ReturnType<typeof vi.fn>).mockReturnValue(createMockRegistryEntry())
    ;(getSessionMessages as ReturnType<typeof vi.fn>).mockResolvedValue([])

    await handleSessionGetMessages(ctx, {
      session_id: 's1',
      limit: 20,
      offset: 5,
      includeSystemMessages: true,
    })

    expect(getSessionMessages).toHaveBeenCalledWith('s1', {
      dir: '/tmp/workdir',
      limit: 20,
      offset: 5,
      includeSystemMessages: true,
    })
  })
})

// ─── handleSessionGetMessages stale session recovery ──────────────

describe('handleSessionGetMessages: stale session recovery', () => {
  it('should call ensureSessionOpen when ended_at=null but registry has no entry', async () => {
    const ctx = createMockContext()
    // session is "active" in DB (ended_at=null)
    const fakeSession = createFakeSession({ ended_at: null })
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    // registry.get returns undefined (session dead or daemon restarted)
    ;(ctx.registry.get as ReturnType<typeof vi.fn>).mockReturnValue(undefined)
    ;(getSessionMessages as ReturnType<typeof vi.fn>).mockResolvedValue([])
    vi.mocked(ensureSessionOpen).mockClear()

    await handleSessionGetMessages(ctx, { session_id: 's1' })

    expect(ensureSessionOpen).toHaveBeenCalledTimes(1)
  })

  it('should NOT call ensureSessionOpen when ended_at is set', async () => {
    const ctx = createMockContext()
    const fakeSession = createFakeSession({ ended_at: Date.now() })
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    ;(getSessionMessages as ReturnType<typeof vi.fn>).mockResolvedValue([])
    vi.mocked(ensureSessionOpen).mockClear()

    await handleSessionGetMessages(ctx, { session_id: 's1' })

    expect(ensureSessionOpen).not.toHaveBeenCalled()
  })

  it('should NOT call ensureSessionOpen when registry already has entry', async () => {
    const ctx = createMockContext()
    const fakeSession = createFakeSession({ ended_at: null })
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    ;(ctx.registry.get as ReturnType<typeof vi.fn>).mockReturnValue({ sessionId: 's1' })
    ;(getSessionMessages as ReturnType<typeof vi.fn>).mockResolvedValue([])
    vi.mocked(ensureSessionOpen).mockClear()

    await handleSessionGetMessages(ctx, { session_id: 's1' })

    expect(ensureSessionOpen).not.toHaveBeenCalled()
  })

  it('should still return messages even if ensureSessionOpen throws', async () => {
    const ctx = createMockContext()
    const fakeSession = createFakeSession({ ended_at: null })
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    ;(ctx.registry.get as ReturnType<typeof vi.fn>).mockReturnValue(undefined)
    vi.mocked(ensureSessionOpen).mockRejectedValueOnce(new Error('spawn failed'))
    const fakeMessages = [{ role: 'user', content: 'hi' }]
    ;(getSessionMessages as ReturnType<typeof vi.fn>).mockResolvedValue(fakeMessages)

    const r = await handleSessionGetMessages(ctx, { session_id: 's1' })

    expect(r).toHaveProperty('messages')
    expect(r.messages).toEqual(fakeMessages)
  })

  it('should call registry.close when ensureSessionOpen throws (兜底清理)', async () => {
    // Bug #8: ensureSessionOpen 失败后 registry entry 可能残留，此处兜底清理
    const ctx = createMockContext()
    const fakeSession = createFakeSession({ ended_at: null })
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    ;(ctx.registry.get as ReturnType<typeof vi.fn>).mockReturnValue(undefined)
    vi.mocked(ctx.registry.close).mockResolvedValue(undefined)
    vi.mocked(ensureSessionOpen).mockRejectedValueOnce(new Error('spawn failed'))
    ;(getSessionMessages as ReturnType<typeof vi.fn>).mockResolvedValue([])

    await handleSessionGetMessages(ctx, { session_id: 's1' })

    // 兜底清理：ensureSessionOpen 抛错后，catch 块应调用 ctx.registry.close
    expect(ctx.registry.close).toHaveBeenCalledWith('s1')
  })
})

// ─── handleSessionInterrupt ────────────────────────────────────────

describe('handleSessionInterrupt', () => {
  it('should throw SessionNotFound when session not found', async () => {
    const ctx = createMockContext()
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(undefined)

    await expect(handleSessionInterrupt(ctx, { session_id: 'nonexistent' })).rejects.toMatchObject({
      code: 'SessionNotFound',
    })
  })

  it('should throw SessionNotOpened when session has ended', async () => {
    const ctx = createMockContext()
    const fakeSession = createFakeSession({ ended_at: Date.now() })
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)

    await expect(handleSessionInterrupt(ctx, { session_id: 's1' })).rejects.toMatchObject({
      code: 'SessionNotOpened',
    })
    expect(ctx.registry.interrupt).not.toHaveBeenCalled()
  })

  it('should interrupt when session is active (ended_at=null)', async () => {
    const ctx = createMockContext()
    const fakeSession = createFakeSession({ ended_at: null })
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    ;(ctx.registry.interrupt as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)

    const r = await handleSessionInterrupt(ctx, { session_id: 's1' })

    expect(ctx.registry.interrupt).toHaveBeenCalledWith('s1')
    expect(r).toHaveProperty('interrupted', true)
  })
})

// ─── handleSessionClose ───────────────────────────────────────────

describe('handleSessionClose', () => {
  it('should throw SessionNotFound when session not found', async () => {
    const ctx = createMockContext()
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(undefined)

    await expect(handleSessionClose(ctx, { id: 'nonexistent' })).rejects.toMatchObject({
      code: 'SessionNotFound',
    })
  })

  it('should close an active session (ended_at=null)', async () => {
    const ctx = createMockContext()
    const fakeSession = createFakeSession({ ended_at: null })
    const closedSession = { ...fakeSession, ended_at: Date.now() }
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    ;(ctx.registry.close as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
    ;(closeSession as ReturnType<typeof vi.fn>).mockReturnValue(closedSession)
    const outRow = { ...closedSession, status: 'ended' }
    vi.mocked(toSessionRowOut).mockReturnValue(outRow as never)

    const r = await handleSessionClose(ctx, { id: 's1' })

    expect(ctx.registry.close).toHaveBeenCalledWith('s1')
    expect(closeSession).toHaveBeenCalledWith(mockDb, 's1')
    expect(r).toHaveProperty('status', 'ended')
  })

  it('should skip registry.close when session already ended', async () => {
    const ctx = createMockContext()
    const endedAt = Date.now()
    const fakeSession = createFakeSession({ ended_at: endedAt })
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    ;(closeSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    const outRow = { ...fakeSession, status: 'ended' }
    vi.mocked(toSessionRowOut).mockReturnValue(outRow as never)

    await handleSessionClose(ctx, { id: 's1' })

    expect(ctx.registry.close).not.toHaveBeenCalled()
    expect(closeSession).toHaveBeenCalledWith(mockDb, 's1')
  })

  it('should throw SessionUpdateFailed when closeSession returns undefined', async () => {
    const ctx = createMockContext()
    const fakeSession = createFakeSession({ ended_at: null })
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    ;(ctx.registry.close as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
    ;(closeSession as ReturnType<typeof vi.fn>).mockReturnValue(undefined)

    await expect(handleSessionClose(ctx, { id: 's1' })).rejects.toMatchObject({
      code: 'SessionUpdateFailed',
    })
  })

  it('should NOT overwrite ended_reason when session is already abandoned', async () => {
    const ctx = createMockContext()
    const fakeSession = createFakeSession({ ended_at: null, ended_reason: 'abandoned' })
    const closedSession = { ...fakeSession, ended_at: Date.now() }
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    ;(ctx.registry.close as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
    ;(closeSession as ReturnType<typeof vi.fn>).mockReturnValue(closedSession)
    // getSession 在 handleSessionClose 中被调用两次：一次检查存在，一次取 fresh
    // 需要先返回 fakeSession（检查），再返回 finalRow（fresh）
    const finalRow = { ...closedSession, ended_reason: 'abandoned' }
    ;(getSession as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(fakeSession)
      .mockReturnValueOnce(finalRow)
    const outRow = { ...finalRow, status: 'ended' }
    vi.mocked(toSessionRowOut).mockReturnValue(outRow as never)

    await handleSessionClose(ctx, { id: 's1' })

    // updateEndedReason 不应被调用（已有 ended_reason）
    expect(updateEndedReason).not.toHaveBeenCalled()
    expect(broadcastSessionUpdated).toHaveBeenCalled()
  })
})

// ─── handleSessionAbandon ──────────────────────────────────────────

describe('handleSessionAbandon', () => {
  it('should throw SessionNotFound when session not found', async () => {
    const ctx = createMockContext()
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(undefined)

    await expect(handleSessionAbandon(ctx, { id: 'nonexistent' })).rejects.toMatchObject({
      code: 'SessionNotFound',
    })
  })

  it('should abandon active session (ended_at=null) with ended_reason=abandoned', async () => {
    const ctx = createMockContext()
    const fakeSession = createFakeSession({ ended_at: null })
    const abandonedSession = { ...fakeSession, ended_at: Date.now(), ended_reason: 'abandoned' }
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    ;(ctx.registry.close as ReturnType<typeof vi.fn>).mockResolvedValue(undefined)
    ;(abandonSession as ReturnType<typeof vi.fn>).mockReturnValue(abandonedSession)
    const outRow = { ...abandonedSession, status: 'ended' }
    vi.mocked(toSessionRowOut).mockReturnValue(outRow as never)

    const r = await handleSessionAbandon(ctx, { id: 's1' })

    expect(ctx.registry.close).toHaveBeenCalledWith('s1')
    expect(abandonSession).toHaveBeenCalledWith(mockDb, 's1')
    expect(r).toHaveProperty('status', 'ended')
    expect(broadcastSessionUpdated).toHaveBeenCalled()
  })

  it('should abandon already-ended session without calling registry.close', async () => {
    const ctx = createMockContext()
    const endedAt = Date.now()
    const fakeSession = createFakeSession({ ended_at: endedAt })
    const abandonedSession = { ...fakeSession, ended_reason: 'abandoned' }
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    ;(abandonSession as ReturnType<typeof vi.fn>).mockReturnValue(abandonedSession)
    const outRow = { ...abandonedSession, status: 'ended' }
    vi.mocked(toSessionRowOut).mockReturnValue(outRow as never)

    await handleSessionAbandon(ctx, { id: 's1' })

    expect(ctx.registry.close).not.toHaveBeenCalled()
    expect(abandonSession).toHaveBeenCalledWith(mockDb, 's1')
    expect(broadcastSessionUpdated).toHaveBeenCalled()
  })
})

// ─── handleSessionGetContextUsage ──────────────────────────────────

describe('handleSessionGetContextUsage', () => {
  it('should throw SessionNotFound when session_id is missing', async () => {
    const ctx = createMockContext()
    await expect(handleSessionGetContextUsage(ctx, {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('should throw SessionNotFound when registry has no entry', async () => {
    const ctx = createMockContext()
    ;(ctx.registry.get as ReturnType<typeof vi.fn>).mockReturnValue(undefined)

    await expect(handleSessionGetContextUsage(ctx, { session_id: 's1' })).rejects.toMatchObject({
      code: 'SessionNotFound',
    })
  })

  it('should return context usage from SDK adapter', async () => {
    const ctx = createMockContext()
    const mockUsage = {
      status: 'available' as const,
      level: 'full' as const,
      usage: {
        categories: [
          { name: 'System prompt', tokens: 201, color: 'promptBorder' },
          { name: 'Messages', tokens: 500, color: 'purple' },
        ],
        totalTokens: 701,
        maxTokens: 200000,
        percentage: 0.35,
      },
    }
    const entry = createMockRegistryEntry({
      session: { getContextUsage: vi.fn().mockResolvedValue(mockUsage) },
    })
    ;(ctx.registry.get as ReturnType<typeof vi.fn>).mockReturnValue(entry)
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue({ runtime_type: 'claude' })

    const r = await handleSessionGetContextUsage(ctx, { session_id: 's1' })

    expect(entry.session.getContextUsage).toHaveBeenCalled()
    expect(r).toEqual({ ...mockUsage, runtime: 'claude' })
  })

  it('should return unavailable for unsupported runtime (CodeBuddy)', async () => {
    const ctx = createMockContext()
    const entry = createMockRegistryEntry({
      session: {
        getContextUsage: vi.fn().mockResolvedValue({
          status: 'unavailable',
          reason: 'sdk_not_supported',
          message: '当前 Runtime 暂不支持上下文窗口用量查询。',
        }),
      },
    })
    ;(ctx.registry.get as ReturnType<typeof vi.fn>).mockReturnValue(entry)
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue({ runtime_type: 'codebuddy' })

    const r = await handleSessionGetContextUsage(ctx, { session_id: 's1' })

    expect(r).toEqual({
      status: 'unavailable',
      reason: 'sdk_not_supported',
      message: '当前 Runtime 暂不支持上下文窗口用量查询。',
      runtime: 'codebuddy',
    })
  })

  it('should return available with basic level (KimiCode)', async () => {
    const ctx = createMockContext()
    const mockUsage = {
      status: 'available' as const,
      level: 'basic' as const,
      usage: {
        totalTokens: 1000,
        maxTokens: 32000,
        rawMaxTokens: 32000,
        percentage: 3.125,
        model: 'kimi-k2',
        source: 'kimicode.getStatus',
      },
    }
    const entry = createMockRegistryEntry({
      session: { getContextUsage: vi.fn().mockResolvedValue(mockUsage) },
    })
    ;(ctx.registry.get as ReturnType<typeof vi.fn>).mockReturnValue(entry)
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue({ runtime_type: 'kimicode' })

    const r = await handleSessionGetContextUsage(ctx, { session_id: 's1' })

    expect(r).toEqual({ ...mockUsage, runtime: 'kimicode' })
  })

  it('should propagate real errors from getContextUsage', async () => {
    const ctx = createMockContext()
    const realError = new Error('SDK call failed')
    const entry = createMockRegistryEntry({
      session: { getContextUsage: vi.fn().mockRejectedValue(realError) },
    })
    ;(ctx.registry.get as ReturnType<typeof vi.fn>).mockReturnValue(entry)
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue({ runtime_type: 'claude' })

    await expect(handleSessionGetContextUsage(ctx, { session_id: 's1' })).rejects.toThrow(
      'SDK call failed',
    )
  })
})
