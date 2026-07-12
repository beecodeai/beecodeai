/**
 * session-store 单元测试 — V4
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/services/agent-client.js', () => ({ getClient: () => null }))

const { useSessionStore } = await import('@/services/session-store.js')

function resetStore() {
  useSessionStore.setState({
    sessions: {},
    messages: {},
    lastSeq: {},
    blocks: {},
    smContexts: {},
    loading: false,
    error: null,
  })
}

beforeEach(() => {
  resetStore()
})

describe('buildBlocks', () => {
  it('messages 为空时也创建 smContext', () => {
    const store = useSessionStore.getState()
    store.setMessages('sess-1', [])
    store.buildBlocks('sess-1')
    const state = useSessionStore.getState()
    expect(state.smContexts['sess-1']).toBeDefined()
    expect(state.smContexts['sess-1'].idCounter).toBe(0)
    expect(state.blocks['sess-1']).toEqual([])
  })

  it('messages 非空时创建 blocks', () => {
    const store = useSessionStore.getState()
    store.setMessages('sess-1', [
      { type: 'user_prompt', text: 'hello' },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'hi' }] },
        parent_tool_use_id: null,
      },
    ])
    store.buildBlocks('sess-1')
    const state = useSessionStore.getState()
    expect(state.smContexts['sess-1']).toBeDefined()
    expect(state.blocks['sess-1'].length).toBeGreaterThan(0)
  })
})

describe('appendBlock', () => {
  it('smContext 不存在时自动初始化并处理消息', () => {
    const store = useSessionStore.getState()
    store.appendBlock('sess-1', {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'hello' }] },
      parent_tool_use_id: null,
    } as any)
    const state = useSessionStore.getState()
    expect(state.smContexts['sess-1']).toBeDefined()
    expect(state.blocks['sess-1'].length).toBeGreaterThan(0)
  })

  it('smContext 存在时正常追加 block', () => {
    const store = useSessionStore.getState()
    store.setMessages('sess-1', [])
    store.buildBlocks('sess-1')
    store.appendBlock('sess-1', {
      type: 'user',
      message: { role: 'user', content: 'hello' },
      parent_tool_use_id: null,
    } as any)
    const state = useSessionStore.getState()
    expect(state.blocks['sess-1'].length).toBeGreaterThan(0)
  })
})

describe('appendSystemBlock', () => {
  it('直接追加 SystemBlock', () => {
    const store = useSessionStore.getState()
    store.appendSystemBlock('sess-1', 'test headline', 'info', 'detail')
    const state = useSessionStore.getState()
    expect(state.blocks['sess-1'].length).toBe(1)
    const b = state.blocks['sess-1'][0] as { type: string; headline: string }
    expect(b.type).toBe('system')
    expect(b.headline).toBe('test headline')
  })
})
