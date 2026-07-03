/**
 * session-lifecycle.ts 单元测试 — ensureSessionOpen 自愈 + markSessionFailed 清理
 *
 * 验证：
 *  - 僵尸 opening（openingPromise=undefined）→ 自愈 fall-through
 *  - markSessionFailed 正确清理 DB + registry
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// ─── hoisted mocks ───────────────────────────────────────────────────

const { mockCloseSession, mockGetSession, mockUpdateConsumedEventId, mockGetLastConsumedEventId } =
  vi.hoisted(() => ({
    mockCloseSession: vi.fn(),
    mockGetSession: vi.fn(),
    mockUpdateConsumedEventId: vi.fn(),
    mockGetLastConsumedEventId: vi.fn(() => 0),
  }))

vi.mock('../../src/db/sessions', () => ({
  closeSession: mockCloseSession,
  getSession: mockGetSession,
  updateConsumedEventId: mockUpdateConsumedEventId,
  getLastConsumedEventId: mockGetLastConsumedEventId,
  listSessions: vi.fn(() => []),
}))

vi.mock('../../src/db/database', () => ({ getDatabase: vi.fn(() => ({})) }))

vi.mock('../../src/db/tasks', () => ({
  getTask: vi.fn(() => undefined),
}))

// 用 vi.hoisted 持有真实 registry 实例
const registryHolder = vi.hoisted(() => ({ current: null as never }))
vi.mock('../../src/session/registry-instance', () => ({
  getRegistry: () => registryHolder.current,
}))

// ─── SUT ─────────────────────────────────────────────────────────────

import { markSessionFailed } from '../../src/services/session-lifecycle'
import type { SessionRegistry } from '../../src/session/registry'
import { SessionRegistry as SessionRegistryImpl } from '../../src/session/registry'

function registry(): SessionRegistry {
  return registryHolder.current as unknown as SessionRegistry
}

// ─── tests ───────────────────────────────────────────────────────────

describe('markSessionFailed', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCloseSession.mockReturnValue(undefined)
    mockGetSession.mockReturnValue({
      id: 's1',
      task_id: 't1',
      agent_id: 'a1',
      workdir: '/tmp/w',
      runtime_type: 'opencode',
      runtime_session_id: null,
      last_consumed_event_id: 0,
      created_at: 1000,
      ended_at: null,
    })
    registryHolder.current = new SessionRegistryImpl({ idleTimeoutMs: 0 }) as never
  })

  it('closeSession 被调用（设置 ended_at）', () => {
    markSessionFailed('s1', 'test error')
    expect(mockCloseSession).toHaveBeenCalledWith(expect.anything(), 's1')
  })

  it('registry entry 被删除（不再残留）', () => {
    const reg = registry()
    reg.registerPlaceholder('s1')
    reg.get('s1')!.status = 'opening' // 模拟僵尸 opening
    expect(reg.get('s1')).toBeDefined()

    markSessionFailed('s1', 'test error')

    // 异步 close 可能还在执行，但 entry 应该已标记 closing 或已删除
    const entry = reg.get('s1')
    // 允许 entry 已删除（正常）或 status=closing（异步中）
    if (entry) {
      expect(entry.status).toBe('closing')
    }
  })

  it('registry entry 不存在时不抛错（优雅降级）', () => {
    expect(() => markSessionFailed('nonexistent', 'test error')).not.toThrow()
    expect(mockCloseSession).toHaveBeenCalled()
  })

  it('session 不存在于 DB 时不抛错（优雅降级）', () => {
    mockGetSession.mockReturnValue(undefined)
    expect(() => markSessionFailed('s1', 'test error')).not.toThrow()
  })
})

describe('ensureSessionOpen: zombie opening 自愈', () => {
  // 此测试验证 SessionRegistry 层面的行为：
  // markTurnRunning 允许从 preparing → turn-running，覆盖 zombie opening 回退场景

  it('preparing 状态的 entry 可以被 markTurnRunning 转换为 turn-running', () => {
    const reg = new SessionRegistryImpl({ idleTimeoutMs: 0 }) as SessionRegistry
    reg.registerPlaceholder('s1')
    reg.attachTurnQueue('s1', [])

    expect(reg.get('s1')!.status).toBe('preparing')

    reg.markTurnRunning('s1')

    // preparing → turn-running（zombie opening 回退为 preparing 后，SDK 开始消费 prompt）
    expect(reg.get('s1')!.status).toBe('turn-running')
  })

  it('opening 状态也可被 markTurnRunning 转换为 turn-running', () => {
    const reg = new SessionRegistryImpl({ idleTimeoutMs: 0 }) as SessionRegistry
    reg.registerPlaceholder('s1')
    reg.get('s1')!.status = 'opening'
    reg.attachTurnQueue('s1', [])

    reg.markTurnRunning('s1')

    // opening → turn-running（reopen 竞态：SDK 早于 startSession 消费 prompt）
    expect(reg.get('s1')!.status).toBe('turn-running')
  })

  it('markTurnRunning 后 openSession 不覆盖 turn-running 为 idle', () => {
    const reg = new SessionRegistryImpl({ idleTimeoutMs: 0 }) as SessionRegistry
    reg.registerPlaceholder('s1')
    reg.attachTurnQueue('s1', [])

    reg.markTurnRunning('s1')
    expect(reg.get('s1')!.status).toBe('turn-running')

    reg.openSession({
      sessionId: 's1',
      runtimeSession: {
        sessionId: 'rs1',
        messages: async function* () {
          await new Promise(() => {})
        },
        interrupt: vi.fn(),
        close: vi.fn(),
      } as never,
    })

    // startSession 检测到 status=turn-running → 不覆盖为 idle
    expect(reg.get('s1')!.status).toBe('turn-running')
  })
})
