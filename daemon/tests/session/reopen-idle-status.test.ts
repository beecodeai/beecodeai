/**
 * 复现场景：session auto-close 后 reopen，界面显示 idle 而非 turn-running
 *
 * 完整链路：
 * 1. session 被 idle timer 自动关闭 → entry 从 registry 删除，DB 设 ended_at
 * 2. 用户发新消息 → handleTaskEventSync → pushEventToActiveSessions
 * 3. pushEventToActiveSessions 跳过 ended session → reopenClosedSessionsForTask
 * 4. ensureSessionOpen → registerPlaceholder(status=opening) → doOpen
 * 5. doOpen: attachTurnQueue(含新消息) → runtime.createSession → registry.openSession
 * 6. openSession → startSession → entry.status='idle' → 广播 idle
 * 7. SDK consumer 异步运行 → consumeEvents → onTurnStart → markTurnRunning → 广播 turn-running
 *
 * 关键问题：如果 markTurnRunning 在 entry.status='opening' 时被调用（SDK 提前消费 prompt），
 * 状态不会变为 turn-running，导致前端永远看到 idle。
 */

// mock DB
vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({ __mock: true })) }))
vi.mock('../../src/db/sessions.js', () => ({
  updateConsumedEventId: vi.fn(),
  getLastConsumedEventId: vi.fn(() => 0),
}))

import { describe, expect, it, vi } from 'vitest'
import type { IRuntimeSession } from '../../src/runtime/interface'
import { SessionRegistry } from '../../src/session/registry'

function makeMockRuntimeSession(): IRuntimeSession {
  return {
    sessionId: 'rs1',
    messages: async function* () {
      await new Promise(() => {}) // 永不结束
    },
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  } as any
}

const COMMENT_EVENT = {
  id: 100,
  task_id: 'task1',
  type: 'comment',
  author_id: 'boss',
  author_type: 'human',
  author_task_id: null,
  created_at: 1000,
  content: 'hello agent',
} as never

describe('reopen session 后状态变化', () => {
  it('正常流程：openSession → idle → markTurnRunning → turn-running', async () => {
    const statuses: string[] = []
    const onStatusChange = vi.fn((_sid: string, status: string) => {
      statuses.push(status)
    })
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onStatusChange })

    // 模拟 doOpen 中的 attachTurnQueue + openSession
    registry.registerPlaceholder('s1')
    registry.get('s1')!.status = 'opening' // ensureSessionOpen 设置
    registry.attachTurnQueue('s1', [COMMENT_EVENT])

    // registry.openSession → startSession → entry.status = 'idle'
    registry.openSession({
      sessionId: 's1',
      agentId: 'agent1',
      taskId: 'task1',
      runtimeSession: makeMockRuntimeSession(),
    })
    expect(registry.get('s1')!.status).toBe('idle')

    // SDK consumer 异步运行后调用 markTurnRunning
    registry.markTurnRunning('s1')
    expect(registry.get('s1')!.status).toBe('turn-running')

    // 状态变化序列应该是: idle → turn-running
    // (opening 状态的广播来自 ensureSessionOpen 内部，不在 onStatusChange 中)
    expect(statuses).toContain('idle')
    expect(statuses).toContain('turn-running')
    await registry.close('s1')
  })

  it('Bug 场景：markTurnRunning 在 opening 状态时被调用，修复后应该变成 turn-running', async () => {
    const statuses: string[] = []
    const onStatusChange = vi.fn((_sid: string, status: string) => {
      statuses.push(status)
    })
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onStatusChange })

    registry.registerPlaceholder('s1')
    registry.get('s1')!.status = 'opening'
    registry.attachTurnQueue('s1', [COMMENT_EVENT])

    // 模拟 SDK 在 openSession 之前就开始消费 prompt（query() 立即启动 subprocess）
    // 此时 entry.status = 'opening'
    registry.markTurnRunning('s1')

    // 修复后：opening 状态下 markTurnRunning 应该改变为 turn-running
    expect(registry.get('s1')!.status).toBe('turn-running')

    // 然后 openSession 被调用
    registry.openSession({
      sessionId: 's1',
      agentId: 'agent1',
      taskId: 'task1',
      runtimeSession: makeMockRuntimeSession(),
    })

    // startSession 不应该覆盖 turn-running 为 idle
    expect(registry.get('s1')!.status).toBe('turn-running')

    // onStatusChange 收到了 'turn-running'
    expect(statuses).toContain('turn-running')
    await registry.close('s1')
  })

  it('markTurnRunning 从 preparing → turn-running 也应该工作', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s1')
    registry.attachTurnQueue('s1', [COMMENT_EVENT])
    // status 仍然是 'preparing'

    registry.markTurnRunning('s1')
    expect(registry.get('s1')!.status).toBe('turn-running')
  })
})
