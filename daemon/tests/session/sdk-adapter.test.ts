/**
 * sdk-adapter.ts 单元测试 — LongLivedSession 核心行为（Route S）
 *
 * LongLivedSession 代理 IRuntimeSession：
 *  - messages() 代理 runtimeSession.messages() 并触发 events
 *  - interrupt/close/getContextUsage 透传到 runtimeSession
 *
 * 测试覆盖：
 *  - 构造后 status='idle'
 *  - start() 幂等
 *  - close → status='closing' + consumer 退出
 *  - consumer 异常 → status='dead' + onDead
 *  - result 消息 → onTurnEnd
 *  - interrupt/close/getContextUsage 透传
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import type { IRuntimeSession } from '../../src/runtime/interface'
import { LongLivedSession } from '../../src/session/sdk-adapter'

/** 创建 mock runtimeSession，messages 可通过闭包控制 */
function makeMockRuntimeSession(opts?: {
  messages?: () => AsyncGenerator<SDKMessage>
  interrupt?: () => Promise<void>
  close?: () => Promise<void>
  getContextUsage?: () => Promise<any>
}): IRuntimeSession {
  return {
    sessionId: 'rs1',
    messages:
      opts?.messages ??
      async function* () {
        await new Promise(() => {}) // 永不结束
      },
    interrupt: opts?.interrupt ?? vi.fn(async () => {}),
    close: opts?.close ?? vi.fn(async () => {}),
    getContextUsage: opts?.getContextUsage,
  } as any
}

describe('LongLivedSession (Route S)', () => {
  it('starts in idle status', () => {
    const rs = makeMockRuntimeSession()
    const session = new LongLivedSession({ sessionId: 's1', runtimeSession: rs })
    expect(session.status).toBe('idle')
  })

  it('start() is idempotent', () => {
    const rs = makeMockRuntimeSession()
    const session = new LongLivedSession({ sessionId: 's1', runtimeSession: rs })
    session.start()
    session.start()
  })

  it('close() transitions to closing and awaits consumer', async () => {
    let closed = false
    const rs = makeMockRuntimeSession({
      messages: async function* () {
        // yield nothing, keep stream alive until closed
        while (!closed) {
          await new Promise((r) => setTimeout(r, 5))
        }
      },
    })
    const session = new LongLivedSession({ sessionId: 's1', runtimeSession: rs })
    session.start()
    await session.close()
    closed = true
    expect(session.status).toBe('closing')
  })

  it('close() on dead session is a no-op', async () => {
    const error = new Error('SDK crashed')
    const rs = makeMockRuntimeSession({
      messages: async function* () {
        yield* [] as never[]
        throw error
      },
    })
    const onDead = vi.fn()
    const session = new LongLivedSession({
      sessionId: 's1',
      runtimeSession: rs,
      events: { onDead },
    })
    session.start()
    await new Promise((r) => setTimeout(r, 10))
    expect(session.status).toBe('dead')
    await expect(session.close()).resolves.toBeUndefined()
  })

  it('consumer exception transitions to dead and emits onDead', async () => {
    const error = new Error('SDK process crashed')
    const rs = makeMockRuntimeSession({
      messages: async function* () {
        yield* [] as never[]
        throw error
      },
    })
    const onDead = vi.fn()
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const session = new LongLivedSession({
      sessionId: 's1',
      runtimeSession: rs,
      events: { onDead },
    })
    session.start()
    await new Promise((r) => setTimeout(r, 10))
    expect(session.status).toBe('dead')
    expect(onDead).toHaveBeenCalledWith(error)
    expect(consoleSpy).toHaveBeenCalled()
    consoleSpy.mockRestore()
  })

  it('interrupt 应透传到 runtimeSession', async () => {
    const interruptSpy = vi.fn(async () => {})
    const rs = makeMockRuntimeSession({ interrupt: interruptSpy })
    const session = new LongLivedSession({ sessionId: 's1', runtimeSession: rs })
    await session.interrupt()
    expect(interruptSpy).toHaveBeenCalled()
  })

  // ─── turn 终态判断：result 消息 → onTurnEnd ─────────────────────────

  it('result subtype=success is_error=false → onTurnEnd(completed)', async () => {
    const onTurnEnd = vi.fn()
    const rs = makeMockRuntimeSession({
      messages: async function* () {
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          duration_ms: 10,
          duration_api_ms: 8,
          num_turns: 1,
          result: 'ok',
          stop_reason: 'end_turn',
          total_cost_usd: 0,
          usage: {} as never,
          modelUsage: {},
          permission_denials: [],
          uuid: 'u1',
          session_id: 's1',
        } as never
        // 保持流开启
        await new Promise(() => {})
      },
    })
    const session = new LongLivedSession({
      sessionId: 's1',
      runtimeSession: rs,
      events: { onTurnEnd },
    })
    session.markTurnStart()
    session.start()
    await new Promise((r) => setTimeout(r, 10))
    expect(onTurnEnd).toHaveBeenCalledWith({ status: 'completed' })
    expect(session.status).toBe('idle')
  })

  it('result subtype=success is_error=true (API 错误) → onTurnEnd(turn-error)', async () => {
    const onTurnEnd = vi.fn()
    const onMessage = vi.fn()
    const rs = makeMockRuntimeSession({
      messages: async function* () {
        yield {
          type: 'assistant',
          message: {
            model: '<synthetic>',
            content: [{ type: 'text', text: 'API Error: 402 ...' }],
          },
          error: 'unknown',
          isApiErrorMessage: true,
          apiErrorStatus: 402,
          parent_tool_use_id: null,
          uuid: 'u-assistant',
          session_id: 's1',
        } as never
        yield {
          type: 'result',
          subtype: 'success',
          is_error: true,
          api_error_status: 402,
          duration_ms: 10,
          duration_api_ms: 8,
          num_turns: 1,
          result: 'API Error: 402 ...',
          stop_reason: 'end_turn',
          total_cost_usd: 0,
          usage: {} as never,
          modelUsage: {},
          permission_denials: [],
          uuid: 'u-result',
          session_id: 's1',
        } as never
        await new Promise(() => {})
      },
    })
    const session = new LongLivedSession({
      sessionId: 's1',
      runtimeSession: rs,
      events: { onTurnEnd, onMessage },
    })
    session.markTurnStart()
    session.start()
    await new Promise((r) => setTimeout(r, 10))

    expect(onTurnEnd).toHaveBeenCalledTimes(1)
    expect(onTurnEnd).toHaveBeenCalledWith({
      status: 'turn-error',
      errorMessage: 'API Error: 402 ...',
    })
    expect(session.status).toBe('idle')
    expect(onMessage).toHaveBeenCalledTimes(2)
  })

  it('result subtype=error_during_execution is_error=true → onTurnEnd(turn-error)', async () => {
    const onTurnEnd = vi.fn()
    const rs = makeMockRuntimeSession({
      messages: async function* () {
        yield {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          duration_ms: 10,
          duration_api_ms: 8,
          num_turns: 1,
          result: '',
          stop_reason: null,
          total_cost_usd: 0,
          usage: {} as never,
          modelUsage: {},
          permission_denials: [],
          errors: ['boom'],
          uuid: 'u1',
          session_id: 's1',
        } as never
        await new Promise(() => {})
      },
    })
    const session = new LongLivedSession({
      sessionId: 's1',
      runtimeSession: rs,
      events: { onTurnEnd },
    })
    session.markTurnStart()
    session.start()
    await new Promise((r) => setTimeout(r, 10))
    expect(onTurnEnd).toHaveBeenCalledWith({ status: 'turn-error', errorMessage: 'boom' })
    expect(session.status).toBe('idle')
  })

  it('assistant 消息（含 tool_use）不会提前触发 onTurnEnd', async () => {
    const onTurnEnd = vi.fn()
    const rs = makeMockRuntimeSession({
      messages: async function* () {
        yield {
          type: 'assistant',
          message: {
            content: [{ type: 'tool_use', name: 'Read', input: {}, id: 't1' }],
          },
          parent_tool_use_id: null,
          uuid: 'u-a',
          session_id: 's1',
        } as never
        await new Promise(() => {})
      },
    })
    const session = new LongLivedSession({
      sessionId: 's1',
      runtimeSession: rs,
      events: { onTurnEnd },
    })
    session.markTurnStart()
    session.start()
    await new Promise((r) => setTimeout(r, 10))
    expect(onTurnEnd).not.toHaveBeenCalled()
    expect(session.status).toBe('turn-running')
  })
})

// ─── RuntimeSession 代理 — getContextUsage 透传 ─────────────────────

describe('LongLivedSession getContextUsage 代理', () => {
  it('getContextUsage 应透传到 runtimeSession', async () => {
    const getContextUsageSpy = vi.fn().mockResolvedValue({
      status: 'available',
      level: 'full',
      usage: { totalTokens: 42, maxTokens: 100, percentage: 42 },
    })
    const rs = makeMockRuntimeSession({ getContextUsage: getContextUsageSpy })
    const session = new LongLivedSession({
      sessionId: 's1',
      runtimeSession: rs,
      events: { onMessage: () => {} },
    })
    const result = await session.getContextUsage()
    expect(getContextUsageSpy).toHaveBeenCalledOnce()
    expect(result).toEqual({
      status: 'available',
      level: 'full',
      usage: { totalTokens: 42, maxTokens: 100, percentage: 42 },
    })
  })

  it('runtimeSession 无 getContextUsage 时应返回 unavailable', async () => {
    const rs = makeMockRuntimeSession()
    const session = new LongLivedSession({
      sessionId: 's2',
      runtimeSession: rs,
      events: { onMessage: () => {} },
    })
    const result = await session.getContextUsage()
    expect(result).toEqual({
      status: 'unavailable',
      reason: 'sdk_not_supported',
      message: '当前 Runtime 暂不支持上下文窗口用量查询。',
    })
  })
})
