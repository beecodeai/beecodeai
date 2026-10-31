/**
 * session-store 单元测试 — V4
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/services/agent-client.js', () => ({ getClient: () => null }))

const { useSessionStore } = await import('@/services/session-store.js')
const { handleSessionEvent } = await import('@/services/session-events.js')

function resetStore() {
  useSessionStore.setState({
    sessionById: {},
    sessionIdsByTask: {},
    latestSessionIdByTaskAgent: {},
    latestSummaryLoadedTaskIds: {},
    messages: {},
    lastSeq: {},
    blocks: {},
    compactionCounts: {},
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

  it('重放历史时统计 context_compaction 标记', () => {
    const store = useSessionStore.getState()
    store.setMessages('sess-c', [
      { _seq: 1, type: 'system', subtype: 'context_compaction' },
      { _seq: 2, type: 'system', subtype: 'context_compaction' },
      { _seq: 3, type: 'system', subtype: 'status', message: 'running' },
    ])
    store.buildBlocks('sess-c')
    expect(useSessionStore.getState().compactionCounts['sess-c']).toBe(2)
  })
})

describe('applySessionEvent', () => {
  it('smContext 不存在时自动初始化并处理消息', () => {
    const store = useSessionStore.getState()
    store.applySessionEvent('sess-1', 1, {
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'hello' }] },
      parent_tool_use_id: null,
    })
    const state = useSessionStore.getState()
    expect(state.smContexts['sess-1']).toBeDefined()
    expect(state.blocks['sess-1'].length).toBeGreaterThan(0)
  })

  it('smContext 存在时正常追加 block', () => {
    const store = useSessionStore.getState()
    store.setMessages('sess-1', [])
    store.buildBlocks('sess-1')
    store.applySessionEvent('sess-1', 1, {
      type: 'user',
      message: { role: 'user', content: 'hello' },
      parent_tool_use_id: null,
    })
    const state = useSessionStore.getState()
    expect(state.blocks['sess-1'].length).toBeGreaterThan(0)
  })

  it('累计 context_compaction 数量，重复 seq 不重复计', () => {
    const store = useSessionStore.getState()
    store.applySessionEvent('sess-c', 1, {
      _seq: 1,
      type: 'system',
      subtype: 'context_compaction',
    })
    store.applySessionEvent('sess-c', 2, {
      _seq: 2,
      type: 'system',
      subtype: 'context_compaction',
    })
    // 重复 seq 在 produce 内被丢弃，不应重复计数
    store.applySessionEvent('sess-c', 2, {
      _seq: 2,
      type: 'system',
      subtype: 'context_compaction',
    })
    store.applySessionEvent('sess-c', 3, { _seq: 3, type: 'system', subtype: 'status' })
    expect(useSessionStore.getState().compactionCounts['sess-c']).toBe(2)
  })

  it('removeSession 清理该会话的压缩计数', () => {
    const store = useSessionStore.getState()
    store.applySessionEvent(7, 1, {
      _seq: 1,
      type: 'system',
      subtype: 'context_compaction',
    })
    expect(useSessionStore.getState().compactionCounts[7]).toBe(1)
    store.removeSession(7)
    expect(useSessionStore.getState().compactionCounts[7]).toBeUndefined()
  })
})

describe('applySessionEvent relay identity defense', () => {
  it.each([NaN, -1, 1.5])('rejects invalid seq %s without contaminating another Session', (seq) => {
    const store = useSessionStore.getState()
    expect(() => store.applySessionEvent('bad', seq, { type: 'system' })).toThrow()
    store.applySessionEvent('good', 1, { _seq: 1, type: 'user_prompt', text: 'ok' })
    const state = useSessionStore.getState()
    expect(state.lastSeq.bad).toBeUndefined()
    expect(state.messages.bad).toBeUndefined()
    expect(state.lastSeq.good).toBe(1)
  })

  it('rejects an empty session id without mutating state', () => {
    const store = useSessionStore.getState()
    expect(() => store.applySessionEvent('', 1, { type: 'system' })).toThrow()
    expect(useSessionStore.getState().lastSeq).toEqual({})
  })
})

describe('applySessionEvent with seq', () => {
  it('seq-based ID generates user: prefix', () => {
    const store = useSessionStore.getState()
    store.applySessionEvent('sess-1', 42, { _seq: 42, type: 'user_prompt', text: 'hello' })
    const state = useSessionStore.getState()
    expect(state.blocks['sess-1'].length).toBe(1)
    const b = state.blocks['sess-1'][0] as { type: string; id: string }
    expect(b.type).toBe('user_message')
    expect(b.id).toBe('user:42')
  })

  it('rolls back message, blocks, and sequence when event handling fails', () => {
    const store = useSessionStore.getState()
    const brokenEvent = {
      get type(): never {
        throw new Error('broken event')
      },
    }

    expect(() => store.applySessionEvent('sess-1', 42, brokenEvent)).toThrow('broken event')

    const state = useSessionStore.getState()
    expect(state.lastSeq['sess-1']).toBeUndefined()
    expect(state.messages['sess-1']).toBeUndefined()
    expect(state.blocks['sess-1']).toBeUndefined()
  })
})

describe('history followed by realtime events', () => {
  it('keeps Codex tool result updates immutable and replayable after history hydration', () => {
    const sessionId = 'sess-realtime'
    const store = useSessionStore.getState()

    store.setMessages(sessionId, [
      { _seq: 1, type: 'user_prompt', text: 'history prompt' },
      {
        _seq: 2,
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'history response' }] },
        parent_tool_use_id: null,
      },
    ])
    store.buildBlocks(sessionId)
    store.setLastSeq(sessionId, 2)

    const firstToolUseId = 'tool-realtime-1'
    expect(() =>
      handleSessionEvent({
        type: 'SDKMessage',
        sessionId,
        seq: 3,
        data: {
          type: 'assistant',
          message: {
            content: [
              {
                type: 'tool_use',
                id: firstToolUseId,
                name: 'Bash',
                input: { command: 'echo first' },
              },
            ],
          },
          parent_tool_use_id: null,
        },
      }),
    ).not.toThrow()

    const firstTool = useSessionStore
      .getState()
      .blocks[sessionId].find(
        (block) => block.type === 'tool_use' && block.toolUseId === firstToolUseId,
      )
    expect(firstTool).toMatchObject({ isRunning: true })
    expect((firstTool as { result?: string }).result).toBeUndefined()

    handleSessionEvent({
      type: 'SDKMessage',
      sessionId,
      seq: 4,
      data: {
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: firstToolUseId, content: 'first result' }],
        },
        parent_tool_use_id: null,
      },
    })

    const completedFirstTool = useSessionStore
      .getState()
      .blocks[sessionId].find(
        (block) => block.type === 'tool_use' && block.toolUseId === firstToolUseId,
      )
    expect(firstTool).toMatchObject({ isRunning: true })
    expect((firstTool as { result?: string }).result).toBeUndefined()
    expect(completedFirstTool).not.toBe(firstTool)
    expect(completedFirstTool).toMatchObject({ isRunning: false, result: 'first result' })

    const secondToolUseId = 'tool-realtime-2'
    handleSessionEvent({
      type: 'SDKMessage',
      sessionId,
      seq: 5,
      data: {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: secondToolUseId,
              name: 'Bash',
              input: { command: 'echo second' },
            },
          ],
        },
        parent_tool_use_id: null,
      },
    })
    handleSessionEvent({
      type: 'SDKMessage',
      sessionId,
      seq: 6,
      data: {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: secondToolUseId, content: 'second result' },
          ],
        },
        parent_tool_use_id: null,
      },
    })

    const blocksBeforeRebuild = useSessionStore.getState().blocks[sessionId]
    store.buildBlocks(sessionId)
    expect(useSessionStore.getState().blocks[sessionId]).toEqual(blocksBeforeRebuild)

    const tools = useSessionStore
      .getState()
      .blocks[sessionId].filter((block) => block.type === 'tool_use')
    expect(tools).toMatchObject([
      { toolUseId: firstToolUseId, isRunning: false, result: 'first result' },
      { toolUseId: secondToolUseId, isRunning: false, result: 'second result' },
    ])
  })

  it('keeps hydrated blocks immutable when a tool_result backfills them', () => {
    const sessionId = 'sess-backfill'
    const store = useSessionStore.getState()
    store.setMessages(sessionId, [{ _seq: 1, type: 'user_prompt', text: 'history prompt' }])
    store.buildBlocks(sessionId)
    store.setLastSeq(sessionId, 1)

    handleSessionEvent({
      type: 'SDKMessage',
      sessionId,
      seq: 2,
      data: {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'ls' } }],
        },
        parent_tool_use_id: null,
      },
    })

    const previousToolBlock = useSessionStore
      .getState()
      .blocks[sessionId].find((block) => block.type === 'tool_use')
    expect(previousToolBlock).toMatchObject({ isRunning: true })

    handleSessionEvent({
      type: 'SDKMessage',
      sessionId,
      seq: 3,
      data: {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok', is_error: false }],
        },
        parent_tool_use_id: null,
      },
    })

    const nextToolBlock = useSessionStore
      .getState()
      .blocks[sessionId].find((block) => block.type === 'tool_use')
    expect(previousToolBlock).toMatchObject({ isRunning: true })
    expect(nextToolBlock).not.toBe(previousToolBlock)
    expect(nextToolBlock).toMatchObject({ isRunning: false, result: 'ok' })
  })
})
