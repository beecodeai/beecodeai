/**
 * session-store 单元测试
 *
 * 验证 buildTurns 和 appendTurn 的 smContext 初始化行为：
 * 1. buildTurns 在 messages 为空时也创建 smContext
 * 2. appendTurn 在 smContext 不存在时自动初始化
 * 3. appendTurn 在 smContext 存在时正常工作
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// Mock agent-client (避免 require SDK 连接)
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => null,
}))

const { useSessionStore } = await import('@/services/session-store.js')

function resetStore() {
  useSessionStore.setState({
    sessions: {},
    messages: {},
    latestState: {},
    turns: {},
    smContexts: {},
    loading: false,
    error: null,
  })
}

// ─── Tests ───────────────────────────────────────────────────────────────

beforeEach(() => {
  resetStore()
})

describe('buildTurns', () => {
  it('messages 为空时也创建 smContext', () => {
    const store = useSessionStore.getState()

    store.setMessages('sess-1', [])
    store.buildTurns('sess-1')

    const state = useSessionStore.getState()
    expect(state.smContexts['sess-1']).toBeDefined()
    expect(state.smContexts['sess-1'].idCounter).toBe(0)
    expect(state.turns['sess-1']).toEqual([])
  })

  it('messages 非空时创建 smContext 和 turns', () => {
    const store = useSessionStore.getState()

    store.setMessages('sess-1', [
      {
        type: 'user',
        message: { role: 'user', content: 'hello' },
        uuid: 'u1',
        session_id: 'sess-1',
      },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'hi' }] },
        parent_tool_use_id: null,
        uuid: 'u2',
        session_id: 'sess-1',
      },
    ])
    store.buildTurns('sess-1')

    const state = useSessionStore.getState()
    expect(state.smContexts['sess-1']).toBeDefined()
    expect(state.turns['sess-1'].length).toBeGreaterThan(0)
  })
})

describe('appendTurn', () => {
  it('smContext 不存在时自动初始化并处理消息', () => {
    const store = useSessionStore.getState()

    // 不调用 buildTurns，直接 appendTurn（smContext 不存在）
    store.appendTurn('sess-1', {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'hello' }] },
      parent_tool_use_id: null,
      uuid: 'u1',
      session_id: 'sess-1',
    })

    const state = useSessionStore.getState()
    // smContext 应该被自动创建
    expect(state.smContexts['sess-1']).toBeDefined()
    // turns 应该有内容
    expect(state.turns['sess-1'].length).toBeGreaterThan(0)
  })

  it('smContext 存在时正常追加 turn', () => {
    const store = useSessionStore.getState()

    // 先 buildTurns 创建 smContext
    store.setMessages('sess-1', [])
    store.buildTurns('sess-1')

    // 确认 smContext 已创建
    expect(useSessionStore.getState().smContexts['sess-1']).toBeDefined()

    // appendTurn 应正常工作
    store.appendTurn('sess-1', {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'world' }] },
      parent_tool_use_id: null,
      uuid: 'u2',
      session_id: 'sess-1',
    })

    const state = useSessionStore.getState()
    expect(state.turns['sess-1'].length).toBeGreaterThan(0)
  })

  it('多次 appendTurn 累积 turns', () => {
    const store = useSessionStore.getState()

    // 不调用 buildTurns，依赖 appendTurn 自动初始化
    store.appendTurn('sess-1', {
      type: 'user',
      message: { role: 'user', content: 'question' },
      uuid: 'u1',
      session_id: 'sess-1',
    })
    store.appendTurn('sess-1', {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'answer' }] },
      parent_tool_use_id: null,
      uuid: 'u2',
      session_id: 'sess-1',
    })

    const state = useSessionStore.getState()
    expect(state.turns['sess-1'].length).toBe(1) // user + assistant = 1 turn
    expect(state.smContexts['sess-1']).toBeDefined()
  })
})
