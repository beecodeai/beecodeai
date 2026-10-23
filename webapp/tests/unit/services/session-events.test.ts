/**
 * session-events 单元测试
 *
 * 验证 SDK 消息（StreamEvent）→ sessionStore.appendMessage + appendBlock：
 * - SDKMessage (assistant text) → appendMessage + appendBlock
 * - SDKMessage (user) → appendMessage + appendBlock
 * - 缺少 sessionId → 不做任何 store 更新
 *
 * 注意：session 状态由后端 registry 管理，通过 session.updated global-event 同步到前端。
 * 前端不再从 SDK 消息推断状态，也不处理 SessionTerminated。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// ─── Mock stores ─────────────────────────────────────────────────────────

const sessionStoreMock = {
  applySessionEvent: vi.fn(),
}

vi.mock('@/services/session-store.js', () => ({
  useSessionStore: {
    getState: () => sessionStoreMock,
  },
}))

// ─── Tests ───────────────────────────────────────────────────────────────

beforeEach(() => {
  sessionStoreMock.applySessionEvent.mockClear()
})

describe('handleSessionEvent', () => {
  it('converts SDKMessage assistant text and delegates one atomic event', async () => {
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
        sessionId: 'sess-1',
      },
    })
    expect(sessionStoreMock.applySessionEvent).toHaveBeenCalledWith(
      'sess-1',
      1,
      expect.objectContaining({ _seq: 1, type: 'assistant' }),
    )
  })

  it('converts SDKMessage user message and delegates one atomic event', async () => {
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
        sessionId: 'sess-1',
      },
    })
    expect(sessionStoreMock.applySessionEvent).toHaveBeenCalledWith(
      'sess-1',
      3,
      expect.objectContaining({ _seq: 3, type: 'user' }),
    )
  })

  it('缺少 sessionId → 不做任何更新', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent({
      type: 'SDKMessage',
      seq: 1,
      data: { type: 'assistant', message: {}, uuid: 'u', sessionId: 'sess-1' },
    })
    expect(sessionStoreMock.applySessionEvent).not.toHaveBeenCalled()
  })

  it.each([NaN, -1, 1.5])('非法 seq %s 不进入 Session store', async (seq) => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent({
      type: 'SDKMessage',
      sessionId: 'sess-1',
      seq,
      data: { type: 'assistant', message: {}, uuid: 'u', sessionId: 'sess-1' },
    })
    expect(sessionStoreMock.applySessionEvent).not.toHaveBeenCalled()
  })

  it('未知但 identity 合法的 event 完整保留为可见系统事件', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent({ type: 'FutureEvent', sessionId: 'sess-1', seq: 8, data: { raw: true } })
    expect(sessionStoreMock.applySessionEvent).toHaveBeenCalledWith('sess-1', 8, {
      _seq: 8,
      type: 'system',
      subtype: 'unknown_content',
      contentType: 'FutureEvent',
      content: expect.stringContaining('FutureEvent'),
    })
  })

  it('已知 SessionTerminated 事件进入专用路由，不伪装成未知消息', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent({
      type: 'SessionTerminated',
      sessionId: 'sess-1',
      seq: 7,
      data: { type: 'SessionTerminated', reason: 'closed' },
    })
    expect(sessionStoreMock.applySessionEvent).toHaveBeenCalledWith('sess-1', 7, {
      _seq: 7,
      type: 'SessionTerminated',
      data: { type: 'SessionTerminated', reason: 'closed' },
    })
  })

  it('子代理活跃性进入专用时间线路由', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent({
      type: 'SubagentActivityChanged',
      sessionId: 'sess-1',
      seq: 9,
      data: { type: 'SubagentActivityChanged', active: true },
    })
    expect(sessionStoreMock.applySessionEvent).toHaveBeenCalledWith('sess-1', 9, {
      _seq: 9,
      _timestamp: undefined,
      type: 'subagent-activity',
      active: true,
    })
  })

  it('event 不是对象 → 安全返回', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    expect(() => handleSessionEvent(null)).not.toThrow()
    expect(() => handleSessionEvent('foo')).not.toThrow()
    expect(() => handleSessionEvent(undefined)).not.toThrow()
  })
})

describe('handleSessionEvent — seq 委托', () => {
  function sdkEvent(seq: number, uuid = `u${seq}`) {
    return {
      type: 'SDKMessage' as const,
      sessionId: 'sess-1',
      seq,
      data: {
        type: 'assistant',
        message: { content: [{ type: 'text', text: `msg-${seq}` }] },
        parent_tool_use_id: null,
        uuid,
        sessionId: 'sess-1',
      },
    }
  }

  it('首次收到事件 → 传递 seq 和归一消息', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent(sdkEvent(1))
    expect(sessionStoreMock.applySessionEvent).toHaveBeenCalledWith(
      'sess-1',
      1,
      expect.objectContaining({ _seq: 1 }),
    )
  })

  it('重复 seq → 交由 store 原子去重', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent(sdkEvent(5))
    handleSessionEvent(sdkEvent(5)) // 重复
    expect(sessionStoreMock.applySessionEvent).toHaveBeenCalledTimes(2)
    expect(sessionStoreMock.applySessionEvent).toHaveBeenLastCalledWith(
      'sess-1',
      5,
      expect.objectContaining({ _seq: 5 }),
    )
  })

  it('seq 回落（旧事件乱序到达）→ 交由 store 原子去重', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent(sdkEvent(10))
    handleSessionEvent(sdkEvent(7)) // 小于水位
    expect(sessionStoreMock.applySessionEvent).toHaveBeenCalledTimes(2)
  })

  it('seq 存在空隙（raw 行被跳过）→ 原样传给 store', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent(sdkEvent(2))
    handleSessionEvent(sdkEvent(9)) // 中间缺少 3..8，是 raw 行的 seq 空隙
    expect(sessionStoreMock.applySessionEvent).toHaveBeenLastCalledWith(
      'sess-1',
      9,
      expect.objectContaining({ _seq: 9 }),
    )
  })

  it('不同 session 之间的水位互不干扰', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent(sdkEvent(20, 'a'))
    const other = sdkEvent(3, 'b')
    other.sessionId = 'sess-2'
    handleSessionEvent(other)
    expect(sessionStoreMock.applySessionEvent).toHaveBeenCalledWith(
      'sess-1',
      20,
      expect.objectContaining({ _seq: 20 }),
    )
    expect(sessionStoreMock.applySessionEvent).toHaveBeenCalledWith(
      'sess-2',
      3,
      expect.objectContaining({ _seq: 3 }),
    )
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
