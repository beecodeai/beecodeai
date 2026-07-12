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

describe('appendBlock with seq', () => {
  it('seq-based ID generates user: prefix', () => {
    const store = useSessionStore.getState()
    store.appendBlock('sess-1', { _seq: 42, type: 'user_prompt', text: 'hello' } as any)
    const state = useSessionStore.getState()
    expect(state.blocks['sess-1'].length).toBe(1)
    const b = state.blocks['sess-1'][0] as { type: string; id: string }
    expect(b.type).toBe('user_message')
    expect(b.id).toBe('user:42')
  })
})
