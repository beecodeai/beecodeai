import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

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
  closeSessionIfNull: vi.fn(),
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

// Mock session-status helpers
vi.mock('../../src/services/session-status', () => ({
  deriveSessionStatus: vi.fn(),
  toSessionRowOut: vi.fn(),
}))

import { abandonSession, closeSessionIfNull, getSession, listSessions } from '../../src/db/sessions'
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
  })

  it('should throw SessionNotFound when session not found', async () => {
    const ctx = createMockContext()
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(undefined)

    await expect(handleSessionGetMessages(ctx, { session_id: 's1' })).rejects.toMatchObject({
      code: 'SessionNotFound',
    })
  })

  it('returns an empty envelope without creating a task directory for a missing store', async () => {
    const ctx = createMockContext()
    const uniqueId = `read-only-${Date.now()}`
    const fakeSession = createFakeSession({ id: uniqueId, task_id: `read-only-task-${Date.now()}` })
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue(fakeSession)
    ;(ctx.registry.get as ReturnType<typeof vi.fn>).mockReturnValue(createMockRegistryEntry())

    const { taskSessionsDir } = await import('../../src/services/task-paths.js')
    const storePath = join(taskSessionsDir(fakeSession.task_id), `${uniqueId}.sqlite`)
    expect(existsSync(storePath)).toBe(false)

    const r = await handleSessionGetMessages(ctx, { session_id: uniqueId })

    expect(r).toHaveProperty('messages')
    expect(r).toHaveProperty('snapshotSeq')
    expect(r).toHaveProperty('hasMore')
    expect(existsSync(storePath)).toBe(false)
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
  it('fails when the legacy product session does not exist', async () => {
    const ctx = createMockContext()
    vi.mocked(getSession).mockReturnValue(undefined)
    await expect(handleSessionClose(ctx, { id: 'missing' })).rejects.toMatchObject({
      code: 'SessionNotFound',
    })
    expect(ctx.registry.close).not.toHaveBeenCalled()
  })

  it('updates only the legacy product row and never shuts down Runtime', async () => {
    const ctx = createMockContext()
    const active = createFakeSession({ ended_at: null })
    const ended = { ...active, ended_at: Date.now() }
    vi.mocked(getSession).mockReturnValue(active)
    vi.mocked(closeSessionIfNull).mockReturnValue(ended)
    vi.mocked(toSessionRowOut).mockReturnValue({ ...ended, status: 'ended' } as never)

    await expect(handleSessionClose(ctx, { id: 's1' })).resolves.toMatchObject({ status: 'ended' })
    expect(closeSessionIfNull).toHaveBeenCalledWith(mockDb, 's1')
    expect(ctx.registry.close).not.toHaveBeenCalled()
  })

  it('returns an already-ended legacy row without touching Runtime', async () => {
    const ctx = createMockContext()
    const ended = createFakeSession({ ended_at: Date.now(), ended_reason: 'closed' })
    vi.mocked(getSession).mockReturnValue(ended)
    vi.mocked(closeSessionIfNull).mockReturnValue(undefined)
    vi.mocked(toSessionRowOut).mockReturnValue({ ...ended, status: 'ended' } as never)

    await handleSessionClose(ctx, { id: 's1' })
    expect(closeSessionIfNull).toHaveBeenCalledWith(mockDb, 's1')
    expect(ctx.registry.close).not.toHaveBeenCalled()
  })
})

// ─── handleSessionAbandon ──────────────────────────────────────────

describe('handleSessionAbandon', () => {
  it('fails when the legacy product session does not exist', async () => {
    const ctx = createMockContext()
    vi.mocked(getSession).mockReturnValue(undefined)
    await expect(handleSessionAbandon(ctx, { id: 'missing' })).rejects.toMatchObject({
      code: 'SessionNotFound',
    })
    expect(ctx.registry.close).not.toHaveBeenCalled()
  })

  it('updates only the legacy product row and never shuts down Runtime', async () => {
    const ctx = createMockContext()
    const active = createFakeSession({ ended_at: null })
    const abandoned = { ...active, ended_at: Date.now(), ended_reason: 'abandoned' }
    vi.mocked(getSession).mockReturnValue(active)
    vi.mocked(abandonSession).mockReturnValue(abandoned)
    vi.mocked(toSessionRowOut).mockReturnValue({ ...abandoned, status: 'ended' } as never)

    await expect(handleSessionAbandon(ctx, { id: 's1' })).resolves.toMatchObject({
      status: 'ended',
    })
    expect(abandonSession).toHaveBeenCalledWith(mockDb, 's1')
    expect(ctx.registry.close).not.toHaveBeenCalled()
  })

  it('fails closed when the legacy product row update is lost', async () => {
    const ctx = createMockContext()
    vi.mocked(getSession).mockReturnValue(createFakeSession())
    vi.mocked(abandonSession).mockReturnValue(undefined)
    await expect(handleSessionAbandon(ctx, { id: 's1' })).rejects.toMatchObject({
      code: 'SessionUpdateFailed',
    })
    expect(ctx.registry.close).not.toHaveBeenCalled()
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

  it('should return unavailable when the control handle omits context usage', async () => {
    const ctx = createMockContext()
    const entry = createMockRegistryEntry({ session: {} })
    ;(ctx.registry.get as ReturnType<typeof vi.fn>).mockReturnValue(entry)
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue({ runtime_type: 'unsupported' })

    const result = await handleSessionGetContextUsage(ctx, { session_id: 's1' })

    expect(result).toEqual({
      status: 'unavailable',
      reason: 'sdk_not_supported',
      message: '当前 Runtime 暂不支持上下文窗口用量查询。',
      runtime: 'unsupported',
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

  it('should return unavailable on error from getContextUsage', async () => {
    const ctx = createMockContext()
    const realError = new Error('SDK call failed')
    const entry = createMockRegistryEntry({
      session: { getContextUsage: vi.fn().mockRejectedValue(realError) },
    })
    ;(ctx.registry.get as ReturnType<typeof vi.fn>).mockReturnValue(entry)
    ;(getSession as ReturnType<typeof vi.fn>).mockReturnValue({ runtime_type: 'claude' })

    const r = await handleSessionGetContextUsage(ctx, { session_id: 's1' })

    expect(r).toEqual({
      status: 'unavailable',
      reason: 'no_data',
      message: '获取上下文窗口用量失败。',
      detail: 'SDK call failed',
      runtime: 'claude',
    })
  })
})
