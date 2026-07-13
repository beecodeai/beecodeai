/**
 * task-event-dualwrite.ts 单元测试 — pushEventToActiveSessions 投递/触发分离
 *
 * 验证决策表：
 *  - turnQueue 已挂（idle/turn-running）→ 投递（enqueue），不触发
 *  - preparing/opening/closing（entry 存在但 turnQueue 未挂）→ 跳过（靠 listTaskEvents 补拉）
 *  - entry 不存在（session 没运行）→ 触发 ensureSessionOpen 恢复
 *  - ended_at != null → 跳过
 *
 * 核心回归：preparing 状态绝不能触发 ensureSessionOpen（否则 workdir 未就绪就 doOpen）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { IRuntimeSession } from '../../src/runtime/interface'

// ─── mocks ────────────────────────────────────────────────────────────

const {
  mockListSessions,
  mockEnsureSessionOpen,
  mockMarkSessionFailed,
  mockEnsureAgentSessionStarted,
} = vi.hoisted(() => ({
  mockListSessions: vi.fn(),
  mockEnsureSessionOpen: vi.fn(),
  mockMarkSessionFailed: vi.fn(),
  mockEnsureAgentSessionStarted: vi
    .fn()
    .mockResolvedValue({ sessionId: 'new-s1', prepareErrors: [] }),
}))

vi.mock('../../src/db/sessions', () => ({ listSessions: mockListSessions }))
vi.mock('../../src/db/database', () => ({ getDatabase: vi.fn(() => ({ __mock: true })) }))
vi.mock('../../src/services/session-lifecycle', () => ({
  ensureSessionOpen: mockEnsureSessionOpen,
  markSessionFailed: mockMarkSessionFailed,
}))
vi.mock('../../src/services/agent-session-starter', () => ({
  ensureAgentSessionStarted: mockEnsureAgentSessionStarted,
  prepareAndStartAgent: vi.fn().mockResolvedValue([]),
}))
// getTask 返回 undefined → 让 reopenClosedSessionsForTask 提前 return，隔离测试（可按需 override）
vi.mock('../../src/db/tasks', () => ({ getTask: vi.fn(() => undefined) }))

// 用 vi.hoisted 持有真实 registry 实例（避免 mock 工厂引用 let 的 used-before-declaration）
const holder = vi.hoisted(() => ({ current: null as never }))
vi.mock('../../src/session/registry-instance', () => ({
  getRegistry: () => holder.current,
}))

// ─── SUT（mock 之后 import）──────────────────────────────────────────

import { pushEventToActiveSessions } from '../../src/handlers/task-event-dualwrite'
import type { SessionRegistry } from '../../src/session/registry'
import { SessionRegistry as SessionRegistryImpl } from '../../src/session/registry'

function registry(): SessionRegistry {
  return holder.current as unknown as SessionRegistry
}

// ─── helpers ─────────────────────────────────────────────────────────

/** 创建 mock runtimeSession（不 yield 消息，让 turnQueue 事件堆积供 drainAll 验证） */
function makeFakeRuntimeSession(): IRuntimeSession {
  return {
    sessionId: 'rs1',
    messages: async function* () {
      // 不 yield，让 turnQueue 事件堆积
      await new Promise(() => {})
    },
    interrupt: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as IRuntimeSession
}

const TASK_ID = 'repo1_1'

function makeEvent(eventId = 100) {
  return {
    id: eventId,
    task_id: TASK_ID,
    type: 'comment',
    author_id: 'boss',
    author_type: 'human',
    created_at: 1,
    content: 'hello',
  } as never
}

function makeSession(sessionId: string, endedAt: number | null = null) {
  return { id: sessionId, task_id: TASK_ID, ended_at: endedAt } as never
}

// ─── tests ───────────────────────────────────────────────────────────

describe('pushEventToActiveSessions（投递/触发分离）', () => {
  beforeEach(() => {
    mockListSessions.mockReset()
    mockEnsureSessionOpen.mockReset()
    mockEnsureSessionOpen.mockResolvedValue(undefined)
    mockMarkSessionFailed.mockReset()
    holder.current = new SessionRegistryImpl({ idleTimeoutMs: 0 }) as never
  })

  it('turnQueue 已挂（idle）→ 投递到 turnQueue，不触发 ensureSessionOpen', async () => {
    const reg = registry()
    reg.registerPlaceholder('s1')
    reg.attachTurnQueue('s1', [])
    reg.openSession({
      sessionId: 's1',
      runtimeSession: makeFakeRuntimeSession(),
    })
    expect(reg.get('s1')!.status).toBe('idle')
    mockListSessions.mockReturnValue([makeSession('s1')])

    pushEventToActiveSessions({} as never, makeEvent())

    expect(mockEnsureSessionOpen).not.toHaveBeenCalled()
    const drained = await reg.get('s1')!.turnQueue.drainAll()
    expect(drained).toHaveLength(1)
    expect(drained[0].event.id).toBe(100)
  })

  it('preparing 状态（entry 存在，turnQueue 未挂）→ 跳过，不投递不触发（核心回归）', () => {
    const reg = registry()
    reg.registerPlaceholder('s1') // preparing，turnQueue 未挂
    mockListSessions.mockReturnValue([makeSession('s1')])

    pushEventToActiveSessions({} as never, makeEvent())

    // 关键：preparing 绝不触发 ensureSessionOpen（否则 workdir 未就绪就 doOpen）
    expect(mockEnsureSessionOpen).not.toHaveBeenCalled()
    expect(reg.get('s1')!.status).toBe('preparing')
  })

  it('entry 不存在（session 没运行）→ 触发 ensureSessionOpen 恢复', () => {
    mockListSessions.mockReturnValue([makeSession('s1')]) // registry 无 s1 entry

    pushEventToActiveSessions({} as never, makeEvent())

    expect(mockEnsureSessionOpen).toHaveBeenCalledWith(expect.anything(), 's1')
  })

  it('ended_at != null 的 session → 跳过（不投递不触发）', () => {
    mockListSessions.mockReturnValue([makeSession('s1', 1234)])

    pushEventToActiveSessions({} as never, makeEvent())

    expect(mockEnsureSessionOpen).not.toHaveBeenCalled()
  })

  it('opening 早挂回归：preparing 状态但 turnQueue 已挂载（attachTurnQueue 后）→ 投递', async () => {
    // 模拟 doOpen 的 attachTurnQueue 已执行（turnQueue 挂载，status 仍 preparing/opening），
    // 此时 async SDK 构建期间事件到达 → 必须投递到 turnQueue，不能丢。
    const reg = registry()
    reg.registerPlaceholder('s1')
    reg.attachTurnQueue('s1', []) // turnQueue 已挂，status 仍 preparing
    expect(reg.get('s1')!.status).toBe('preparing')
    mockListSessions.mockReturnValue([makeSession('s1')])

    pushEventToActiveSessions({} as never, makeEvent())

    expect(mockEnsureSessionOpen).not.toHaveBeenCalled()
    const drained = await reg.get('s1')!.turnQueue.drainAll()
    expect(drained).toHaveLength(1)
    expect(drained[0].event.id).toBe(100)
  })

  it('ensureSessionOpen 失败时 .catch 不重复调 markSessionFailed（内层已负责）', async () => {
    mockEnsureSessionOpen.mockRejectedValue(new Error('spawn failed'))
    mockListSessions.mockReturnValue([makeSession('s1')])

    pushEventToActiveSessions({} as never, makeEvent())

    // 等待 microtask：.catch 回调会在 microtask 队列执行
    await new Promise((r) => setTimeout(r, 10))

    expect(mockEnsureSessionOpen).toHaveBeenCalled()
    // 关键断言：外层 .catch 不应再调 markSessionFailed
    expect(mockMarkSessionFailed).not.toHaveBeenCalled()
  })
})

describe('reopenClosedSessionsForTask（abandoned 恢复）', () => {
  beforeEach(() => {
    mockListSessions.mockReset()
    mockEnsureSessionOpen.mockReset()
    mockEnsureSessionOpen.mockResolvedValue(undefined)
    mockEnsureAgentSessionStarted.mockReset()
    mockEnsureAgentSessionStarted.mockResolvedValue({ sessionId: 'new-s1', prepareErrors: [] })
    holder.current = new SessionRegistryImpl({ idleTimeoutMs: 0 }) as never
  })

  it('all-abandoned sessions → creates fresh session via ensureAgentSessionStarted', async () => {
    const { getTask } = await import('../../src/db/tasks')
    vi.mocked(getTask).mockReturnValue({
      id: TASK_ID,
      repo_id: 'repo1',
      agent_ids: ['agent-a'],
      status: 'open',
    } as never)

    // listSessions 返回全部 abandoned 的 session（无可 reopen 的）
    mockListSessions.mockReturnValue([
      { id: 's1', task_id: TASK_ID, agent_id: 'agent-a', ended_at: 1, ended_reason: 'abandoned' },
    ])

    const reg = registry()
    pushEventToActiveSessions({} as never, makeEvent())

    // 等待 microtask
    await new Promise((r) => setTimeout(r, 10))

    expect(mockEnsureAgentSessionStarted).toHaveBeenCalledWith(
      reg,
      expect.anything(),
      TASK_ID,
      'agent-a',
      expect.any(Function),
      expect.any(Function),
    )
  })

  it('non-abandoned closed session → reopen, not create new', async () => {
    const { getTask } = await import('../../src/db/tasks')
    vi.mocked(getTask).mockReturnValue({
      id: TASK_ID,
      repo_id: 'repo1',
      agent_ids: ['agent-a'],
      status: 'open',
    } as never)

    // listSessions 返回 closed（非 abandoned）的 session
    mockListSessions.mockReturnValue([
      { id: 's1', task_id: TASK_ID, agent_id: 'agent-a', ended_at: 1, ended_reason: 'closed' },
    ])

    pushEventToActiveSessions({} as never, makeEvent())

    await new Promise((r) => setTimeout(r, 10))

    expect(mockEnsureSessionOpen).toHaveBeenCalledWith(expect.anything(), 's1')
    expect(mockEnsureAgentSessionStarted).not.toHaveBeenCalled()
  })

  it('active session exists → no recovery action', async () => {
    const { getTask } = await import('../../src/db/tasks')
    vi.mocked(getTask).mockReturnValue({
      id: TASK_ID,
      repo_id: 'repo1',
      agent_ids: ['agent-a'],
      status: 'open',
    } as never)

    // listSessions 返回活跃 session（ended_at === null）
    mockListSessions.mockReturnValue([
      { id: 's1', task_id: TASK_ID, agent_id: 'agent-a', ended_at: null },
    ])

    // 注册 session 到 registry 使其真正"活跃"
    const reg = registry()
    reg.registerPlaceholder('s1')
    reg.attachTurnQueue('s1', [])
    reg.openSession({
      sessionId: 's1',
      runtimeSession: makeFakeRuntimeSession(),
    })

    pushEventToActiveSessions({} as never, makeEvent())

    await new Promise((r) => setTimeout(r, 10))

    // session 已在 registry 中且 active → reopenClosedSessionsForTask 应跳过
    expect(mockEnsureAgentSessionStarted).not.toHaveBeenCalled()
  })
})
