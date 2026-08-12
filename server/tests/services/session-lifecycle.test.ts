/**
 * session-lifecycle.ts 单元测试 — openSessionRuntime 自愈 + markSessionFailed 清理
 *
 * 验证：
 *  - 僵尸 opening（openingPromise=undefined）→ openSessionRuntime 自愈 fall-through
 *  - markSessionFailed 正确清理 DB + registry
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// ─── hoisted mocks ───────────────────────────────────────────────────

const {
  mockCloseSession,
  mockGetSession,
  mockUpdateConsumedEventId,
  mockGetLastConsumedEventId,
  mockHandleTaskEvent,
  mockGetAgent,
  mockBroadcastSessionUpdated,
} = vi.hoisted(() => ({
  mockCloseSession: vi.fn(),
  mockGetSession: vi.fn(),
  mockUpdateConsumedEventId: vi.fn(),
  mockGetLastConsumedEventId: vi.fn(() => 0),
  mockHandleTaskEvent: vi.fn().mockResolvedValue(undefined),
  mockGetAgent: vi.fn(),
  mockBroadcastSessionUpdated: vi.fn(),
}))

vi.mock('../../src/db/sessions', () => ({
  closeSession: mockCloseSession,
  getSession: mockGetSession,
  updateConsumedEventId: mockUpdateConsumedEventId,
  getLastConsumedEventId: mockGetLastConsumedEventId,
  updateEndedReason: vi.fn(),
  listSessions: vi.fn(() => []),
}))

vi.mock('../../src/db/database', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/services/agent-memory', () => ({ getEffectiveAgentMemory: vi.fn(() => '') }))

vi.mock('../../src/db/tasks', () => ({
  getTask: vi.fn(() => undefined),
}))

vi.mock('../../src/db/agents', () => ({
  getAgent: mockGetAgent,
}))

vi.mock('../../src/handlers/task-event', () => ({
  handleTaskEvent: mockHandleTaskEvent,
}))

vi.mock('../../src/handlers/broadcast', () => ({
  broadcastSessionUpdated: mockBroadcastSessionUpdated,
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
    mockBroadcastSessionUpdated.mockImplementation(() => {})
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
    mockHandleTaskEvent.mockResolvedValue(undefined)
    mockGetAgent.mockReturnValue({
      id: 'a1',
      display_name: 'Test Agent',
      provider_id: 'provider-xyz',
      description: '',
      runtime_type: 'claude',
      order: null,
      created_at: 0,
      updated_at: 0,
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

  it('错误评论包含 Agent ID 和 Provider ID', async () => {
    markSessionFailed('s1', 'CODEBUDDY_API_KEY is required')

    // 等待 microtask（handleTaskEvent 是 fire-and-forget）
    await new Promise((r) => setTimeout(r, 10))

    expect(mockHandleTaskEvent).toHaveBeenCalledTimes(1)
    const callArg = mockHandleTaskEvent.mock.calls[0][0]
    const callOpts = mockHandleTaskEvent.mock.calls[0][1]
    expect(callArg.type).toBe('comment')
    expect(callArg.content).toContain('Agent: a1')
    expect(callArg.content).toContain('Provider: provider-xyz')
    expect(callArg.content).toContain('CODEBUDDY_API_KEY is required')
    expect(callArg.content).toMatch(
      /^❌ Agent session 启动失败 \(Agent: a1, Provider: provider-xyz\)：/,
    )
    expect(callOpts).toEqual({ wakeAgents: false })
  })

  it('Agent 查不到时 Provider 回退为 unknown', async () => {
    mockGetAgent.mockReturnValue(undefined)

    markSessionFailed('s1', 'spawn error')

    await new Promise((r) => setTimeout(r, 10))

    expect(mockHandleTaskEvent).toHaveBeenCalledTimes(1)
    const callArg = mockHandleTaskEvent.mock.calls[0][0]
    expect(callArg.content).toContain('Agent: a1')
    expect(callArg.content).toContain('Provider: unknown')
  })

  it('registry 未初始化时 fallback 广播仍包含 store_path（SessionRowOut 字段扩展回归）', () => {
    // 让 closeSession 返回有效值以进入广播路径
    mockCloseSession.mockReturnValue({
      id: 's1',
      task_id: 't1',
      agent_id: 'a1',
      workdir: '/tmp/w',
      runtime_type: 'opencode',
      runtime_session_id: null,
      last_consumed_event_id: 0,
      created_at: 1000,
      ended_at: null,
      ended_reason: null,
    })
    // fresh 读取（closeSession 后重新查询）需要包含 ended_reason
    mockGetSession.mockReturnValue({
      id: 's1',
      task_id: 't1',
      agent_id: 'a1',
      workdir: '/tmp/w',
      runtime_type: 'opencode',
      runtime_session_id: null,
      last_consumed_event_id: 0,
      created_at: 1000,
      ended_at: Date.now(),
      ended_reason: 'failed',
    })
    // 模拟 registry 未初始化 → toSessionRowOut 抛错 → 进入 fallback
    registryHolder.current = null as never

    markSessionFailed('s1', 'registry missing')

    // 应通过 fallback 路径调用广播（不抛错）
    expect(mockBroadcastSessionUpdated).toHaveBeenCalledTimes(1)
    const arg = mockBroadcastSessionUpdated.mock.calls[0][0]
    expect(arg).toHaveProperty('store_path')
    expect(arg.store_path).toContain('t1')
    expect(arg.store_path).toContain('s1.sqlite')
    expect(arg.status).toBe('failed')
  })
})

describe('openSessionRuntime: registry 状态转换支撑', () => {
  it('preparing 状态的 entry 可以被 markTurnRunning 转换为 turn-running', () => {
    const reg = new SessionRegistryImpl({ idleTimeoutMs: 0 }) as SessionRegistry
    reg.registerPlaceholder('s1')
    reg.attachTurnQueue('s1', [])

    expect(reg.get('s1')!.status).toBe('preparing')
    reg.markTurnRunning('s1')
    expect(reg.get('s1')!.status).toBe('turn-running')
  })

  it('opening 状态也可被 markTurnRunning 转换为 turn-running', () => {
    const reg = new SessionRegistryImpl({ idleTimeoutMs: 0 }) as SessionRegistry
    reg.registerPlaceholder('s1')
    reg.get('s1')!.status = 'opening'
    reg.attachTurnQueue('s1', [])

    reg.markTurnRunning('s1')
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

    expect(reg.get('s1')!.status).toBe('turn-running')
  })
})
