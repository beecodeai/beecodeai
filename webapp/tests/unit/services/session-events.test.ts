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
  lastSeq: {} as Record<string, number>,
  setLastSeq: vi.fn((sid: string, seq: number) => {
    const prev = sessionStoreMock.lastSeq[sid]
    sessionStoreMock.lastSeq[sid] = prev === undefined ? seq : Math.max(prev, seq)
  }),
  appendMessage: vi.fn(),
  appendBlock: vi.fn(),
  appendSystemBlock: vi.fn(),
}

vi.mock('@/services/session-store.js', () => ({
  useSessionStore: {
    getState: () => sessionStoreMock,
  },
}))

// ─── Tests ───────────────────────────────────────────────────────────────

beforeEach(() => {
  sessionStoreMock.lastSeq = {}
  sessionStoreMock.setLastSeq.mockClear()
  sessionStoreMock.appendMessage.mockClear()
  sessionStoreMock.appendBlock.mockClear()
})

describe('handleSessionEvent', () => {
  it('SDKMessage(assistant text) → appendMessage + appendBlock', async () => {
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
    expect(sessionStoreMock.appendBlock).toHaveBeenCalledWith('sess-1', expect.any(Object))
  })

  it('SDKMessage(user) → appendMessage + appendBlock', async () => {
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
    expect(sessionStoreMock.appendBlock).toHaveBeenCalledWith('sess-1', expect.any(Object))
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

describe('handleSessionEvent — seq 去重与水位', () => {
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
        session_id: 'sess-1',
      },
    }
  }

  it('首次收到事件 → 记录水位并追加', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent(sdkEvent(1))
    expect(sessionStoreMock.setLastSeq).toHaveBeenCalledWith('sess-1', 1)
    expect(sessionStoreMock.appendMessage).toHaveBeenCalledTimes(1)
  })

  it('重复 seq → 丢弃（不追加、不移动水位）', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent(sdkEvent(5))
    expect(sessionStoreMock.setLastSeq).toHaveBeenLastCalledWith('sess-1', 5)
    sessionStoreMock.appendMessage.mockClear()
    sessionStoreMock.setLastSeq.mockClear()

    handleSessionEvent(sdkEvent(5)) // 重复
    expect(sessionStoreMock.appendMessage).not.toHaveBeenCalled()
    expect(sessionStoreMock.setLastSeq).not.toHaveBeenCalled()
  })

  it('seq 回落（旧事件乱序到达）→ 丢弃', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent(sdkEvent(10))
    sessionStoreMock.appendMessage.mockClear()
    sessionStoreMock.setLastSeq.mockClear()

    handleSessionEvent(sdkEvent(7)) // 小于水位
    expect(sessionStoreMock.appendMessage).not.toHaveBeenCalled()
  })

  it('seq 存在空隙（raw 行被跳过）→ 仍可正常追加，不报错', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent(sdkEvent(2))
    handleSessionEvent(sdkEvent(9)) // 中间缺少 3..8，是 raw 行的 seq 空隙
    expect(sessionStoreMock.appendMessage).toHaveBeenCalledTimes(2)
    expect(sessionStoreMock.setLastSeq).toHaveBeenLastCalledWith('sess-1', 9)
  })

  it('不同 session 之间的水位互不干扰', async () => {
    const { handleSessionEvent } = await import('@/services/session-events.js')
    handleSessionEvent(sdkEvent(20, 'a'))
    const other = sdkEvent(3, 'b')
    other.sessionId = 'sess-2'
    handleSessionEvent(other)
    expect(sessionStoreMock.setLastSeq).toHaveBeenCalledWith('sess-1', 20)
    expect(sessionStoreMock.setLastSeq).toHaveBeenCalledWith('sess-2', 3)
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
