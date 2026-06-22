/**
 * session-events 单元测试
 *
 * 验证 SDK 消息（StreamEvent）→ sessionStore.appendMessage + appendTurn：
 * - SDKMessage (assistant text) → appendMessage + appendTurn
 * - SDKMessage (user) → appendMessage + appendTurn
 * - 缺少 sessionId → 不做任何 store 更新
 *
 * 注意：session 状态由后端 registry 管理，通过 session.updated global-event 同步到前端。
 * 前端不再从 SDK 消息推断状态，也不处理 SessionTerminated。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// ─── Mock stores ─────────────────────────────────────────────────────────

const sessionStoreMock = {
  appendMessage: vi.fn(),
  appendTurn: vi.fn(),
}

vi.mock('@/services/session-store.js', () => ({
  useSessionStore: {
    getState: () => sessionStoreMock,
  },
}))

// ─── Tests ───────────────────────────────────────────────────────────────

beforeEach(() => {
  sessionStoreMock.appendMessage.mockClear()
  sessionStoreMock.appendTurn.mockClear()
})

describe('handleSessionEvent', () => {
  it('SDKMessage(assistant text) → appendMessage + appendTurn', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent({
      type: 'SDKMessage',
      sessionId: 'sess-1',
      seq: 1,
      data: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'hi' }] },
        parent_tool_use_id: null,
        uuid: 'u1',
        session_id: 'sess-1',
      },
    })
    expect(sessionStoreMock.appendMessage).toHaveBeenCalledTimes(1)
    expect(sessionStoreMock.appendMessage).toHaveBeenCalledWith('sess-1', expect.any(Object))
    expect(sessionStoreMock.appendTurn).toHaveBeenCalledWith('sess-1', expect.any(Object))
  })

  it('SDKMessage(user) → appendMessage + appendTurn', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent({
      type: 'SDKMessage',
      sessionId: 'sess-1',
      seq: 3,
      data: {
        type: 'user',
        message: { role: 'user', content: 'hi' },
        parent_tool_use_id: null,
        uuid: 'u3',
        session_id: 'sess-1',
      },
    })
    expect(sessionStoreMock.appendMessage).toHaveBeenCalledTimes(1)
    expect(sessionStoreMock.appendTurn).toHaveBeenCalledWith('sess-1', expect.any(Object))
  })

  it('缺少 sessionId → 不做任何更新', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent({
      type: 'SDKMessage',
      seq: 1,
      data: { type: 'assistant', message: {}, uuid: 'u', session_id: 'sess-1' },
    })
    expect(sessionStoreMock.appendMessage).not.toHaveBeenCalled()
  })

  it('event 不是对象 → 安全返回', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    expect(() => handleSessionEvent(null)).not.toThrow()
    expect(() => handleSessionEvent('foo')).not.toThrow()
    expect(() => handleSessionEvent(undefined)).not.toThrow()
  })
})

describe('initSessionEvents / cleanupSessionEvents', () => {
  it('注册回调并返回取消订阅函数', async () => {
    const { initSessionEvents, cleanupSessionEvents } = await import('@/services/session-events.js')
    const unsub = vi.fn()
    const onEvent = vi.fn(() => unsub)
    initSessionEvents({ onEvent })

    expect(onEvent).toHaveBeenCalledTimes(1)
    expect(onEvent.mock.calls[0][0]).toBeTypeOf('function')

    cleanupSessionEvents()
    expect(unsub).toHaveBeenCalledTimes(1)
  })

  it('重复 init 会清理上一次的监听器', async () => {
    const { initSessionEvents } = await import('@/services/session-events.js')
    const unsub1 = vi.fn()
    const unsub2 = vi.fn()
    initSessionEvents({ onEvent: () => unsub1 })
    initSessionEvents({ onEvent: () => unsub2 })

    expect(unsub1).toHaveBeenCalledTimes(1)
    expect(unsub2).not.toHaveBeenCalled()
  })

  it('cleanupSessionEvents 幂等', async () => {
    const { cleanupSessionEvents } = await import('@/services/session-events.js')
    expect(() => {
      cleanupSessionEvents()
      cleanupSessionEvents()
    }).not.toThrow()
  })
})
