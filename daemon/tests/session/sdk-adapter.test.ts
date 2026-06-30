/**
 * sdk-adapter.ts 单元测试 — LongLivedSession 核心行为（事件驱动重构后）
 *
 * 新设计：
 *  - LongLivedSession 接收外部 prompt: AsyncIterable<SDKUserMessage>
 *  - 不再内部管理 TurnQueue 或 sendPrompt
 *  - 消费者循环：for await (msg of query) → onMessage / onTurnEnd
 *
 * 测试覆盖：
 *  - 构造后 status='idle'
 *  - start() 幂等
 *  - close → status='closing' + consumer 退出
 *  - consumer 异常 → status='dead' + onDead
 *  - consumer death 记录错误日志
 */

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import { LongLivedSession, type QueryFactory } from '../../src/session/sdk-adapter'

/** 创建一个可控的 prompt 流（push 消息触发 yield） */
function makePromptStream() {
  const queue: SDKUserMessage[] = []
  let resolveNext: (() => void) | null = null
  let closed = false
  return {
    push(msg: SDKUserMessage): void {
      queue.push(msg)
      resolveNext?.()
      resolveNext = null
    },
    close(): void {
      closed = true
      resolveNext?.()
      resolveNext = null
    },
    stream: {
      [Symbol.asyncIterator]: async function* (): AsyncGenerator<SDKUserMessage> {
        while (true) {
          if (queue.length > 0) {
            yield queue.shift()!
            continue
          }
          if (closed) return
          await new Promise<void>((r) => {
            resolveNext = r
          })
        }
      },
    },
  }
}

describe('LongLivedSession (事件驱动重构后)', () => {
  it('starts in idle status', () => {
    const ps = makePromptStream()
    const session = new LongLivedSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps.stream,
    })
    expect(session.status).toBe('idle')
    ps.close()
  })

  it('start() is idempotent', () => {
    const ps = makePromptStream()
    const session = new LongLivedSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps.stream,
    })
    session.start()
    session.start()
    ps.close()
  })

  it('close() transitions to closing and awaits consumer', async () => {
    const ps = makePromptStream()
    const session = new LongLivedSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps.stream,
    })
    session.start()
    ps.close()
    await session.close()
    expect(session.status).toBe('closing')
  })

  it('close() on dead session is a no-op', async () => {
    const ps = makePromptStream()
    const error = new Error('SDK crashed')
    const queryFactory: QueryFactory = () =>
      ({
        [Symbol.asyncIterator]: async function* () {
          yield* [] as never[]
          throw error
        },
        interrupt: async () => {},
      }) as never
    const onDead = vi.fn()
    const session = new LongLivedSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps.stream,
      events: { onDead },
      queryFactory,
    })
    session.start()
    await new Promise((r) => setTimeout(r, 10))
    expect(session.status).toBe('dead')
    await expect(session.close()).resolves.toBeUndefined()
  })

  it('consumer exception transitions to dead and emits onDead', async () => {
    const ps = makePromptStream()
    const error = new Error('SDK process crashed')
    const queryFactory: QueryFactory = () =>
      ({
        [Symbol.asyncIterator]: async function* () {
          yield* [] as never[]
          throw error
        },
        interrupt: async () => {},
      }) as never
    const onDead = vi.fn()
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const session = new LongLivedSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps.stream,
      events: { onDead },
      queryFactory,
    })
    session.start()
    await new Promise((r) => setTimeout(r, 10))
    expect(session.status).toBe('dead')
    expect(onDead).toHaveBeenCalledWith(error)
    expect(consoleSpy).toHaveBeenCalled()
    consoleSpy.mockRestore()
    ps.close()
  })

  it('interrupt when not turn-running is a no-op', async () => {
    const ps = makePromptStream()
    const interruptSpy = vi.fn(async () => {})
    const queryFactory: QueryFactory = () =>
      ({
        [Symbol.asyncIterator]: async function* (): AsyncGenerator<SDKMessage> {
          // 不产出任何消息，session 保持 idle
          await new Promise(() => {}) // 永不结束
        },
        interrupt: interruptSpy,
      }) as never
    const session = new LongLivedSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps.stream,
      queryFactory,
    })
    session.start()
    await session.interrupt()
    // interrupt 未被调用（因为 status 不是 turn-running）
    expect(interruptSpy).not.toHaveBeenCalled()
    ps.close()
  })

  // ─── turn 终态判断：result 消息 → onTurnEnd ─────────────────────────

  /** 构造可控的 query：yield 一组 SDKMessage 后保持流开启 */
  function makeQueryFactory(messages: SDKMessage[]): QueryFactory {
    return () =>
      ({
        [Symbol.asyncIterator]: async function* (): AsyncGenerator<SDKMessage> {
          for (const m of messages) yield m
          // 保持流开启（模拟 long-lived session）
          await new Promise(() => {})
        },
        interrupt: async () => {},
      }) as never
  }

  it('result subtype=success is_error=false → onTurnEnd(completed)', async () => {
    const ps = makePromptStream()
    const onTurnEnd = vi.fn()
    const session = new LongLivedSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps.stream,
      events: { onTurnEnd },
      queryFactory: makeQueryFactory([
        {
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
        } as never,
      ]),
    })
    session.markTurnStart()
    session.start()
    await new Promise((r) => setTimeout(r, 10))
    expect(onTurnEnd).toHaveBeenCalledWith({ status: 'completed' })
    expect(session.status).toBe('idle')
    ps.close()
  })

  it('result subtype=success is_error=true (API 错误如 402) → onTurnEnd(turn-error)', async () => {
    const ps = makePromptStream()
    const onTurnEnd = vi.fn()
    const onMessage = vi.fn()
    // 模拟 SDK 在 API 错误时的消息流：assistant(isApiErrorMessage) → result(is_error=true)
    const assistantMsg = {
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
    const resultMsg = {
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
    const session = new LongLivedSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps.stream,
      events: { onTurnEnd, onMessage },
      queryFactory: makeQueryFactory([assistantMsg, resultMsg]),
    })
    session.markTurnStart()
    session.start()
    await new Promise((r) => setTimeout(r, 10))

    // 关键断言：assistant 消息到达时不会提前触发 onTurnEnd
    // 只在 result 消息到达时触发一次
    expect(onTurnEnd).toHaveBeenCalledTimes(1)
    expect(onTurnEnd).toHaveBeenCalledWith({ status: 'turn-error' })
    expect(session.status).toBe('idle')
    // 两条消息都转发给 onMessage
    expect(onMessage).toHaveBeenCalledTimes(2)
    ps.close()
  })

  it('result subtype=error_during_execution is_error=true → onTurnEnd(turn-error)', async () => {
    const ps = makePromptStream()
    const onTurnEnd = vi.fn()
    const session = new LongLivedSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps.stream,
      events: { onTurnEnd },
      queryFactory: makeQueryFactory([
        {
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
        } as never,
      ]),
    })
    session.markTurnStart()
    session.start()
    await new Promise((r) => setTimeout(r, 10))
    expect(onTurnEnd).toHaveBeenCalledWith({ status: 'turn-error' })
    expect(session.status).toBe('idle')
    ps.close()
  })

  it('assistant 消息（含 tool_use）不会提前触发 onTurnEnd', async () => {
    const ps = makePromptStream()
    const onTurnEnd = vi.fn()
    const assistantMsg = {
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', name: 'Read', input: {}, id: 't1' }],
      },
      parent_tool_use_id: null,
      uuid: 'u-a',
      session_id: 's1',
    } as never
    const session = new LongLivedSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps.stream,
      events: { onTurnEnd },
      queryFactory: makeQueryFactory([assistantMsg]),
    })
    session.markTurnStart()
    session.start()
    await new Promise((r) => setTimeout(r, 10))
    // 没有 result 消息 → onTurnEnd 不应被触发
    expect(onTurnEnd).not.toHaveBeenCalled()
    // session 仍是 turn-running
    expect(session.status).toBe('turn-running')
    ps.close()
  })
})

// ─── RuntimeSession 代理路径 — getContextUsage 透传 ─────────────────────

describe('LongLivedSession (runtimeSession 代理)', () => {
  it('getContextUsage 应透传到 runtimeSession', async () => {
    const getContextUsageSpy = vi.fn().mockResolvedValue({ totalTokens: 42 })
    const runtimeSession = {
      sessionId: 'rs1',
      messages: async function* () {
        yield* [] as SDKMessage[]
      },
      interrupt: vi.fn(),
      close: vi.fn(),
      getContextUsage: getContextUsageSpy,
    }
    const session = new LongLivedSession({
      sessionId: 's1',
      runtimeSession,
      events: {
        onMessage: () => {},
      },
    })
    const result = await session.getContextUsage()
    expect(getContextUsageSpy).toHaveBeenCalledOnce()
    expect(result).toEqual({ totalTokens: 42 })
  })

  it('runtimeSession 无 getContextUsage 时应抛明确错误', async () => {
    const runtimeSession = {
      sessionId: 'rs2',
      messages: async function* () {
        yield* [] as SDKMessage[]
      },
      interrupt: vi.fn(),
      close: vi.fn(),
      // 无 getContextUsage — Codex/OpenCode 的现状
    }
    const session = new LongLivedSession({
      sessionId: 's2',
      runtimeSession,
      events: {
        onMessage: () => {},
      },
    })
    await expect(session.getContextUsage()).rejects.toThrow('not available')
  })
})
